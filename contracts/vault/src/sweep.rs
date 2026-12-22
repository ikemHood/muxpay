use super::{Error, Key, Vault, VaultArgs, VaultClient};
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contractclient, contractevent, contractimpl, contracttype, symbol_short, token, vec, Address,
    Env, IntoVal, Symbol, Vec, U256,
};

const BPS: u32 = 10_000;

#[contracttype]
#[derive(Debug, Eq, PartialEq)]
pub struct SweepPreview {
    pub fair_out: i128,
    pub min_out: i128,
    pub pool_out: i128,
    pub pool_deviation_bps: u32,
    pub ok: bool,
}

#[contractevent]
pub struct Swept {
    #[topic]
    pub token_in: Address,
    pub amount_in: i128,
    pub amount_out: i128,
    pub fair_out: i128,
    pub min_out: i128,
}

#[allow(dead_code)]
#[contractclient(name = "GuardClient")]
pub trait Guard {
    fn quote(
        from: Symbol,
        to: Symbol,
        amount_in: i128,
        decimals_in: u32,
        decimals_out: u32,
    ) -> i128;
}

#[allow(dead_code)]
#[contractclient(name = "RouterClient")]
pub trait Router {
    fn router_get_amounts_out(amount_in: i128, path: Vec<Address>) -> Vec<i128>;
    fn router_pair_for(token_a: Address, token_b: Address) -> Address;
    fn swap_exact_tokens_for_tokens(
        amount_in: i128,
        amount_out_min: i128,
        path: Vec<Address>,
        to: Address,
        deadline: u64,
    ) -> Vec<i128>;
}

#[contractimpl]
impl Vault {
    pub fn set_price_guard(env: Env, guard: Address) -> Result<(), Error> {
        Self::owner(env.clone())?.require_auth();
        env.storage().instance().set(&Key::PriceGuard, &guard);
        Ok(())
    }

    pub fn set_router(env: Env, router: Address) -> Result<(), Error> {
        Self::owner(env.clone())?.require_auth();
        env.storage().instance().set(&Key::Router, &router);
        Ok(())
    }

    pub fn set_settlement(env: Env, token: Address, asset_key: Symbol) -> Result<(), Error> {
        Self::set_token_key(env.clone(), token.clone(), asset_key)?;
        env.storage().instance().set(&Key::Settlement, &token);
        Ok(())
    }

    pub fn set_token_key(env: Env, token: Address, asset_key: Symbol) -> Result<(), Error> {
        Self::owner(env.clone())?.require_auth();
        env.storage()
            .instance()
            .set(&Key::TokenKey(token), &asset_key);
        Ok(())
    }

    pub fn set_max_slippage_bps(env: Env, bps: u32) -> Result<(), Error> {
        Self::owner(env.clone())?.require_auth();
        if bps >= BPS {
            return Err(Error::InvalidSlippage);
        }
        env.storage().instance().set(&Key::Slippage, &bps);
        Ok(())
    }

    // Read-only comparison also supports routes to other configured tokens.
    pub fn guard_check(
        env: Env,
        token_in: Address,
        amount_in: i128,
        path: Vec<Address>,
    ) -> Result<SweepPreview, Error> {
        if amount_in <= 0 {
            return Err(Error::InvalidAmount);
        }
        if path.len() < 2 || path.first() != Some(token_in.clone()) {
            return Err(Error::InvalidPath);
        }
        for i in 0..path.len() {
            let token = path.get(i).ok_or(Error::InvalidPath)?;
            if path.first_index_of(&token) != Some(i) {
                return Err(Error::InvalidPath);
            }
        }

        let out = path.last().ok_or(Error::InvalidPath)?;
        let storage = env.storage().instance();
        let from_key: Symbol = storage
            .get(&Key::TokenKey(token_in.clone()))
            .ok_or(Error::MissingConfig)?;
        let to_key: Symbol = storage
            .get(&Key::TokenKey(out.clone()))
            .ok_or(Error::MissingConfig)?;
        let guard: Address = storage.get(&Key::PriceGuard).ok_or(Error::MissingConfig)?;
        let router: Address = storage.get(&Key::Router).ok_or(Error::MissingConfig)?;
        let decimals = |address: &Address| {
            token::TokenClient::new(&env, address)
                .try_decimals()
                .ok()
                .and_then(Result::ok)
                .ok_or(Error::PriceGuardRejected)
        };
        let fair_out = GuardClient::new(&env, &guard)
            .try_quote(
                &from_key,
                &to_key,
                &amount_in,
                &decimals(&token_in)?,
                &decimals(&out)?,
            )
            .ok()
            .and_then(Result::ok)
            .filter(|price| *price > 0)
            .ok_or(Error::PriceGuardRejected)?;

        let slippage: u32 = storage.get(&Key::Slippage).unwrap_or(100);
        let fair = U256::from_u128(&env, fair_out as u128);
        let bps = |value| U256::from_u32(&env, value);
        let min_out = fair
            .mul(&bps(BPS - slippage))
            .div(&bps(BPS))
            .to_u128()
            .ok_or(Error::PriceGuardRejected)? as i128;
        if min_out <= 0 {
            return Err(Error::PriceGuardRejected);
        }
        let pool_out = RouterClient::new(&env, &router)
            .try_router_get_amounts_out(&amount_in, &path)
            .ok()
            .and_then(Result::ok)
            .filter(|amounts| amounts.len() == path.len())
            .and_then(|amounts| amounts.last())
            .filter(|amount| *amount >= 0)
            .ok_or(Error::RouterRejected)?;
        let distance = U256::from_u128(&env, pool_out.abs_diff(fair_out)).mul(&bps(BPS));
        let pool_deviation_bps = distance
            .div(&fair)
            .to_u128()
            .and_then(|value| u32::try_from(value).ok())
            .unwrap_or(u32::MAX);
        // A quote far above fair value also signals a pool that has diverged from its reference.
        let ok =
            pool_out >= min_out && (pool_out <= fair_out || distance <= fair.mul(&bps(slippage)));
        Ok(SweepPreview {
            fair_out,
            min_out,
            pool_out,
            pool_deviation_bps,
            ok,
        })
    }

    pub fn sweep(
        env: Env,
        caller: Address,
        token_in: Address,
        amount_in: i128,
        path: Vec<Address>,
    ) -> Result<i128, Error> {
        if caller != Self::owner(env.clone())?
            && Self::operator(env.clone()) != Some(caller.clone())
        {
            return Err(Error::Unauthorized);
        }
        caller.require_auth();
        let storage = env.storage().instance();
        let settlement: Address = storage.get(&Key::Settlement).ok_or(Error::MissingConfig)?;
        if path.last().as_ref() != Some(&settlement) {
            return Err(Error::InvalidPath);
        }
        let preview = Self::guard_check(env.clone(), token_in.clone(), amount_in, path.clone())?;
        if !preview.ok {
            return Err(Error::PoolPriceDeviates);
        }
        let router: Address = storage.get(&Key::Router).ok_or(Error::MissingConfig)?;
        let router = RouterClient::new(&env, &router);
        let pair = router
            .try_router_pair_for(&token_in, &path.get(1).ok_or(Error::InvalidPath)?)
            .ok()
            .and_then(Result::ok)
            .ok_or(Error::RouterRejected)?;
        let vault = env.current_contract_address();
        env.authorize_as_current_contract(vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: token_in.clone(),
                    fn_name: symbol_short!("transfer"),
                    args: (vault.clone(), pair, amount_in).into_val(&env),
                },
                sub_invocations: vec![&env],
            }),
        ]);
        let deadline = env.ledger().timestamp().saturating_add(300);
        let amount_out = router
            .try_swap_exact_tokens_for_tokens(
                &amount_in,
                &preview.min_out,
                &path,
                &vault,
                &deadline,
            )
            .ok()
            .and_then(Result::ok)
            .filter(|amounts| amounts.len() == path.len())
            .and_then(|amounts| amounts.last())
            .filter(|amount| *amount >= preview.min_out)
            .ok_or(Error::RouterRejected)?;
        Swept {
            token_in,
            amount_in,
            amount_out,
            fair_out: preview.fair_out,
            min_out: preview.min_out,
        }
        .publish(&env);
        Ok(amount_out)
    }
}
