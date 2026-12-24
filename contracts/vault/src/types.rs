//! Storage keys, errors, events and results.

use soroban_sdk::{contracterror, contractevent, contracttype, Address};

// Deployed vaults store these names, so renaming one would lose its value.
#[allow(clippy::enum_variant_names)]
#[contracttype]
pub(crate) enum Key {
    Owner,
    Operator,
    PriceGuard,
    Router,
    Settlement,
    TokenKey(Address),
    Slippage,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvalidAmount = 1,
    Unauthorized = 2,
    MissingOwner = 3,
    MissingConfig = 4,
    InvalidPath = 5,
    InvalidSlippage = 6,
    PriceGuardRejected = 7,
    RouterRejected = 8,
    PoolPriceDeviates = 9,
}

#[contractevent]
pub struct Withdraw {
    pub token: Address,
    pub to: Address,
    pub amount: i128,
}

#[contractevent]
pub struct Refund {
    #[topic]
    pub invoice_id: u64,
    pub token: Address,
    pub to: Address,
    pub amount: i128,
}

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
