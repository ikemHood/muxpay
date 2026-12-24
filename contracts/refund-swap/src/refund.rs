//! Takes a sale's proceeds from the vault, swaps them back and pays the customer.

use crate::{
    clients::{RouterClient, VaultClient},
    types::{Error, Key, SwapRefund},
};
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    symbol_short, token, vec, Address, Env, IntoVal, MuxedAddress,
};

/// The converted sale to return, and who gets the money.
pub struct Sale {
    pub owner: Address,
    pub vault: Address,
    pub token_in: Address,
    pub amount_in: i128,
    pub token_out: Address,
    pub to: Address,
    pub invoice_id: u64,
}

pub fn set_router(env: &Env, router: &Address) {
    env.storage().instance().set(&Key::Router, router);
}

pub fn router(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&Key::Router)
        .ok_or(Error::MissingConfig)
}

pub fn refund(env: &Env, sale: Sale) -> Result<i128, Error> {
    // Signing here too ties the vault's refund to this recipient.
    sale.owner.require_auth();
    let router = RouterClient::new(env, &router(env)?);
    let Sale {
        owner,
        vault,
        token_in,
        amount_in,
        token_out,
        to,
        invoice_id,
    } = sale;
    let path = vec![env, token_in.clone(), token_out.clone()];
    let vault_client = VaultClient::new(env, &vault);
    let preview = vault_client.guard_check(&token_in, &amount_in, &path);
    if !preview.ok {
        return Err(Error::PoolPriceDeviates);
    }

    let this = env.current_contract_address();
    vault_client.refund(
        &owner,
        &token_in,
        MuxedAddress::from(this.clone()),
        &amount_in,
        &invoice_id,
    );

    let pair = router.router_pair_for(&token_in, &token_out);
    authorize_transfer(env, &token_in, pair, amount_in);
    let deadline = env.ledger().timestamp().saturating_add(300);
    let amount_out = router
        .swap_exact_tokens_for_tokens(&amount_in, &preview.min_out, &path, &this, &deadline)
        .last()
        .filter(|amount| *amount >= preview.min_out)
        .ok_or(Error::RouterRejected)?;
    token::TokenClient::new(env, &token_out).transfer(&this, &to, &amount_out);
    SwapRefund {
        vault,
        invoice_id,
        to,
        token_in,
        amount_in,
        token_out,
        amount_out,
    }
    .publish(env);
    Ok(amount_out)
}

/// Lets the router move exactly this amount from this contract to the pair.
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
