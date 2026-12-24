#![no_std]
//! Holds pooled token balances for muxed invoice addresses.
//! Converts treasury balances through a configured router and price guard.
//!
//! The work happens in:
//! - `config`: owner, operator and conversion settings
//! - `payouts`: withdrawals and refunds
//! - `sweep`: price checks and conversions

use soroban_sdk::{contract, contractimpl, Address, Env, MuxedAddress, Symbol, Vec};

mod clients;
mod config;
mod payouts;
mod sweep;
mod types;

use types::Key;
pub use types::{Error, Refund, SweepPreview, Swept, Withdraw};

#[contract]
pub struct Vault;

#[contractimpl]
impl Vault {
    // Everything is set at deployment, so whoever pays for a merchant's vault never needs the
    // merchant's signature. Later changes go through the owner-only setters.
    #[allow(clippy::too_many_arguments)]
    pub fn __constructor(
        env: Env,
        owner: Address,
        operator: Address,
        price_guard: Address,
        router: Address,
        settlement: Address,
        settlement_key: Symbol,
        token_keys: Vec<(Address, Symbol)>,
    ) {
        config::init(
            &env,
            config::Settings {
                owner,
                operator,
                price_guard,
                router,
                settlement,
                settlement_key,
                token_keys,
            },
        );
    }

    pub fn owner(env: Env) -> Result<Address, Error> {
        config::owner(&env)
    }

    pub fn operator(env: Env) -> Option<Address> {
        config::operator(&env)
    }

    pub fn set_operator(env: Env, operator: Address) -> Result<(), Error> {
        config::set(&env, &Key::Operator, &operator)
    }

    pub fn set_price_guard(env: Env, guard: Address) -> Result<(), Error> {
        config::set(&env, &Key::PriceGuard, &guard)
    }

    pub fn set_router(env: Env, router: Address) -> Result<(), Error> {
        config::set(&env, &Key::Router, &router)
    }

    pub fn set_settlement(env: Env, token: Address, asset_key: Symbol) -> Result<(), Error> {
        config::set_settlement(&env, token, asset_key)
    }

    pub fn set_token_key(env: Env, token: Address, asset_key: Symbol) -> Result<(), Error> {
        config::set(&env, &Key::TokenKey(token), &asset_key)
    }

    pub fn set_max_slippage_bps(env: Env, bps: u32) -> Result<(), Error> {
        config::set_max_slippage_bps(&env, bps)
    }

    pub fn withdraw(env: Env, token: Address, to: MuxedAddress, amount: i128) -> Result<(), Error> {
        payouts::withdraw(&env, token, to, amount)
    }

    pub fn refund(
        env: Env,
        caller: Address,
        token: Address,
        to: MuxedAddress,
        amount: i128,
        invoice_id: u64,
    ) -> Result<(), Error> {
        payouts::refund(&env, caller, token, to, amount, invoice_id)
    }

    pub fn guard_check(
        env: Env,
        token_in: Address,
        amount_in: i128,
        path: Vec<Address>,
    ) -> Result<SweepPreview, Error> {
        sweep::guard_check(&env, token_in, amount_in, path)
    }

    pub fn sweep(
        env: Env,
        caller: Address,
        token_in: Address,
        amount_in: i128,
        path: Vec<Address>,
    ) -> Result<i128, Error> {
        sweep::sweep(&env, caller, token_in, amount_in, path)
    }
}

#[cfg(test)]
mod test;
