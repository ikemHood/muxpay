//! The oracle contracts and the answers they give.

use soroban_sdk::{contractclient, contracttype, Address, BytesN, String, Symbol, I256, U256};

#[contracttype]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
pub struct ReflectorPrice {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
pub struct RedstonePrice {
    pub package_timestamp: u64,
    pub price: U256,
    pub write_timestamp: u64,
}

#[contracttype]
pub struct Round {
    pub answer: I256,
    pub round_id: u64,
    pub timestamp: u64,
}

#[allow(dead_code)]
#[contractclient(name = "ReflectorClient")]
pub trait Reflector {
    fn decimals() -> u32;
    fn lastprice(asset: Asset) -> Option<ReflectorPrice>;
}

// Soroban returns the successful value directly. try_ calls also catch oracle errors.
#[allow(dead_code)]
#[contractclient(name = "RedstoneClient")]
pub trait Redstone {
    fn read_price_data_for_feed(feed_id: String) -> RedstonePrice;
}

#[allow(dead_code)]
#[contractclient(name = "ChainlinkClient")]
pub trait Chainlink {
    fn latest_round(data_id: BytesN<32>, decimals: u32) -> Round;
}
