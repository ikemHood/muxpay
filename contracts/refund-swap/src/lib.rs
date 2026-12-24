#![no_std]
//! Refunds a converted sale in the token the customer paid with.
//! Takes the sale's proceeds from the merchant's vault, swaps them back and pays the customer,
//! all in one transaction signed by the vault's owner. It never holds a balance between calls.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    symbol_short, token, vec, Address, Env, IntoVal, MuxedAddress, Vec,
};

#[contracttype]
enum Key {
    Router,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    MissingConfig = 1,
    RouterRejected = 2,
    PoolPriceDeviates = 3,
}

/// Matches the vault's `SweepPreview`.
#[contracttype]
pub struct Preview {
    pub fair_out: i128,
    pub min_out: i128,
    pub pool_out: i128,
    pub pool_deviation_bps: u32,
    pub ok: bool,
}

#[contractevent]
pub struct SwapRefund {
    #[topic]
    pub vault: Address,
    #[topic]
    pub invoice_id: u64,
    pub to: Address,
    pub token_in: Address,
    pub amount_in: i128,
    pub token_out: Address,
    pub amount_out: i128,
}

#[allow(dead_code)]
#[contractclient(name = "VaultClient")]
pub trait Vault {
    fn guard_check(token_in: Address, amount_in: i128, path: Vec<Address>) -> Preview;
    fn refund(caller: Address, token: Address, to: MuxedAddress, amount: i128, invoice_id: u64);
}

#[allow(dead_code)]
#[contractclient(name = "RouterClient")]
pub trait Router {
    fn router_pair_for(token_a: Address, token_b: Address) -> Address;
    fn swap_exact_tokens_for_tokens(
        amount_in: i128,
        amount_out_min: i128,
        path: Vec<Address>,
        to: Address,
        deadline: u64,
    ) -> Vec<i128>;
}

#[contract]
pub struct RefundSwap;

#[contractimpl]
impl RefundSwap {
    pub fn __constructor(env: Env, router: Address) {
        env.storage().instance().set(&Key::Router, &router);
    }

    pub fn router(env: Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&Key::Router)
            .ok_or(Error::MissingConfig)
    }

    /// Spends exactly `amount_in` from the vault and returns what the customer received.
    #[allow(clippy::too_many_arguments)]
    pub fn refund(
        env: Env,
        owner: Address,
        vault: Address,
        token_in: Address,
        amount_in: i128,
        token_out: Address,
        to: Address,
        invoice_id: u64,
    ) -> Result<i128, Error> {
        // Signing here too ties the vault's refund to this recipient.
        owner.require_auth();
        let router_id = Self::router(env.clone())?;
        let path = vec![&env, token_in.clone(), token_out.clone()];
        let vault_client = VaultClient::new(&env, &vault);
        let preview = vault_client.guard_check(&token_in, &amount_in, &path);
        if !preview.ok {
            return Err(Error::PoolPriceDeviates);
        }

        let this = env.current_contract_address();
        vault_client.refund(
            &owner,
            &token_in,
            &MuxedAddress::from(this.clone()),
            &amount_in,
            &invoice_id,
        );

        let router = RouterClient::new(&env, &router_id);
        let pair = router.router_pair_for(&token_in, &token_out);
        env.authorize_as_current_contract(vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: token_in.clone(),
                    fn_name: symbol_short!("transfer"),
                    args: (this.clone(), pair, amount_in).into_val(&env),
                },
                sub_invocations: vec![&env],
            }),
        ]);
        let deadline = env.ledger().timestamp().saturating_add(300);
        let amount_out = router
            .swap_exact_tokens_for_tokens(&amount_in, &preview.min_out, &path, &this, &deadline)
            .last()
            .filter(|amount| *amount >= preview.min_out)
            .ok_or(Error::RouterRejected)?;
        token::TokenClient::new(&env, &token_out).transfer(&this, &to, &amount_out);
        SwapRefund {
            vault,
            invoice_id,
            to,
            token_in,
            amount_in,
            token_out,
            amount_out,
        }
        .publish(&env);
        Ok(amount_out)
    }
}

#[cfg(test)]
mod test;
