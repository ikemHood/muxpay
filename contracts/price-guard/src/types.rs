//! Feed settings, results, errors and storage keys.

use soroban_sdk::{contracterror, contracttype, Address, BytesN, String, Symbol};

#[contracttype]
pub struct FeedConfig {
    pub reflector: ReflectorFeed,
    pub redstone: RedstoneFeed,
    pub chainlink: ChainlinkFeed,
    pub min_sources: u32,
    pub max_spread_bps: u32,
}

#[contracttype]
pub enum ReflectorFeed {
    Disabled,
    Enabled(Address, Symbol, u64),
}

#[contracttype]
pub enum RedstoneFeed {
    Disabled,
    Enabled(Address, String, u64),
}

#[contracttype]
pub enum ChainlinkFeed {
    Disabled,
    Enabled(Address, BytesN<32>, u64),
}

#[contracttype]
#[derive(Debug, Eq, PartialEq)]
pub struct GuardedPrice {
    pub price: i128,
    pub sources: u32,
    pub spread_bps: u32,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Debug, Clone)]
pub struct Reading {
    pub source: Symbol,
    pub price: Option<i128>,
    pub age_secs: Option<u64>,
    pub used: bool,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum GuardError {
    NotEnoughSources = 1,
    SpreadTooWide = 2,
    UnknownAsset = 3,
    BadPrice = 4,
    InvalidConfig = 5,
}

#[contracttype]
pub(crate) enum Key {
    Admin,
    Feed(Symbol),
}
