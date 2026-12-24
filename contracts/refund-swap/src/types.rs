//! Storage keys, errors, events and the vault's price check result.

use soroban_sdk::{contracterror, contractevent, contracttype, Address};

#[contracttype]
pub(crate) enum Key {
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
