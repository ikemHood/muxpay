//! Converts vault balances, but only at a price the guard supports.

use crate::{
    clients::{GuardClient, RouterClient},
    config::{self, BPS},
    types::{Error, Key, SweepPreview, Swept},
};
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    symbol_short, token, vec, Address, Env, IntoVal, Symbol, Vec, U256,
};

/// Compares the pool with the price guard without moving money. The target can be any configured token.
pub fn guard_check(
    env: &Env,
    token_in: Address,
    amount_in: i128,
    path: Vec<Address>,
) -> Result<SweepPreview, Error> {
    if amount_in <= 0 {
        return Err(Error::InvalidAmount);
    }
    check_path(&token_in, &path)?;
    let out = path.last().ok_or(Error::InvalidPath)?;
    let from_key: Symbol = config::required(env, &Key::TokenKey(token_in.clone()))?;
    let to_key: Symbol = config::required(env, &Key::TokenKey(out.clone()))?;
    let guard: Address = config::required(env, &Key::PriceGuard)?;
    let router: Address = config::required(env, &Key::Router)?;
    let decimals = |address: &Address| {
        token::TokenClient::new(env, address)
            .try_decimals()
            .ok()
            .and_then(Result::ok)
            .ok_or(Error::PriceGuardRejected)
    };
    let fair_out = GuardClient::new(env, &guard)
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

    let slippage = config::slippage_bps(env);
    let fair = U256::from_u128(env, fair_out as u128);
    let bps = |value| U256::from_u32(env, value);
    let min_out = fair
        .mul(&bps(BPS - slippage))
        .div(&bps(BPS))
        .to_u128()
        .ok_or(Error::PriceGuardRejected)? as i128;
    if min_out <= 0 {
        return Err(Error::PriceGuardRejected);
    }
    let pool_out = RouterClient::new(env, &router)
        .try_router_get_amounts_out(&amount_in, &path)
        .ok()
        .and_then(Result::ok)
        .filter(|amounts| amounts.len() == path.len())
        .and_then(|amounts| amounts.last())
        .filter(|amount| *amount >= 0)
        .ok_or(Error::RouterRejected)?;
    let distance = U256::from_u128(env, pool_out.abs_diff(fair_out)).mul(&bps(BPS));
    let pool_deviation_bps = distance
        .div(&fair)
        .to_u128()
        .and_then(|value| u32::try_from(value).ok())
        .unwrap_or(u32::MAX);
    // A quote far above fair value also signals a pool that has diverged from its reference.
    let ok = pool_out >= min_out && (pool_out <= fair_out || distance <= fair.mul(&bps(slippage)));
    Ok(SweepPreview {
        fair_out,
        min_out,
        pool_out,
        pool_deviation_bps,
        ok,
    })
}

pub fn sweep(
    env: &Env,
    caller: Address,
    token_in: Address,
    amount_in: i128,
    path: Vec<Address>,
) -> Result<i128, Error> {
    if caller != config::owner(env)? && config::operator(env) != Some(caller.clone()) {
        return Err(Error::Unauthorized);
    }
    caller.require_auth();
    let settlement: Address = config::required(env, &Key::Settlement)?;
    if path.last().as_ref() != Some(&settlement) {
        return Err(Error::InvalidPath);
    }
    let preview = guard_check(env, token_in.clone(), amount_in, path.clone())?;
    if !preview.ok {
        return Err(Error::PoolPriceDeviates);
    }
    let router: Address = config::required(env, &Key::Router)?;
    let router = RouterClient::new(env, &router);
    let pair = router
        .try_router_pair_for(&token_in, &path.get(1).ok_or(Error::InvalidPath)?)
        .ok()
        .and_then(Result::ok)
        .ok_or(Error::RouterRejected)?;
    let vault = env.current_contract_address();
    authorize_transfer(env, &token_in, pair, amount_in);
    let deadline = env.ledger().timestamp().saturating_add(300);
    let amount_out = router
        .try_swap_exact_tokens_for_tokens(&amount_in, &preview.min_out, &path, &vault, &deadline)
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
    .publish(env);
    Ok(amount_out)
}

/// A path starts at the input token and visits no token twice.
fn check_path(token_in: &Address, path: &Vec<Address>) -> Result<(), Error> {
    if path.len() < 2 || path.first().as_ref() != Some(token_in) {
        return Err(Error::InvalidPath);
    }
    for i in 0..path.len() {
        let token = path.get(i).ok_or(Error::InvalidPath)?;
        if path.first_index_of(&token) != Some(i) {
            return Err(Error::InvalidPath);
        }
    }
    Ok(())
}

/// Lets the router move exactly this amount from the vault to the first pair.
fn authorize_transfer(env: &Env, token: &Address, pair: Address, amount: i128) {
    env.authorize_as_current_contract(vec![
        env,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: token.clone(),
                fn_name: symbol_short!("transfer"),
                args: (env.current_contract_address(), pair, amount).into_val(env),
            },
            sub_invocations: vec![env],
        }),
    ]);
}
