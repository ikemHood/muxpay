#![no_std]
//! A price other contracts can rely on: the median of several oracles, refused when they
//! are stale or disagree.
//!
//! The work happens in:
//! - `feeds`: which oracles price each asset
//! - `oracles`: reading and normalizing their answers
//! - `pricing`: the median, the spread check and quotes

use soroban_sdk::{contract, contractimpl, Address, Env, Symbol, Vec};

mod clients;
mod feeds;
mod oracles;
mod pricing;
mod types;

pub use clients::{Asset, RedstonePrice, ReflectorPrice, Round};
pub use types::{
    ChainlinkFeed, FeedConfig, GuardError, GuardedPrice, Reading, RedstoneFeed, ReflectorFeed,
};

#[contract]
pub struct PriceGuard;

#[contractimpl]
impl PriceGuard {
    pub fn __constructor(env: Env, admin: Address) {
        feeds::set_admin(&env, &admin);
    }

    pub fn set_feed(env: Env, asset: Symbol, config: FeedConfig) -> Result<(), GuardError> {
        feeds::set_feed(&env, asset, config)
    }

    pub fn feed(env: Env, asset: Symbol) -> Option<FeedConfig> {
        feeds::feed(&env, asset)
    }

    pub fn readings(env: Env, asset: Symbol) -> Result<Vec<Reading>, GuardError> {
        oracles::readings(&env, asset)
    }

    pub fn price(env: Env, asset: Symbol) -> Result<GuardedPrice, GuardError> {
        pricing::price(&env, asset)
    }

    pub fn quote(
        env: Env,
        from: Symbol,
        to: Symbol,
        amount_in: i128,
        decimals_in: u32,
        decimals_out: u32,
    ) -> Result<i128, GuardError> {
        pricing::quote(&env, from, to, amount_in, decimals_in, decimals_out, false)
    }

    pub fn quote_ceil(
        env: Env,
        from: Symbol,
        to: Symbol,
        amount_in: i128,
        decimals_in: u32,
        decimals_out: u32,
    ) -> Result<i128, GuardError> {
        pricing::quote(&env, from, to, amount_in, decimals_in, decimals_out, true)
    }
}

#[cfg(test)]
mod test;
