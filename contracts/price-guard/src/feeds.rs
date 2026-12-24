//! Which oracles price each asset. Only the admin can change them.

use crate::types::{ChainlinkFeed, FeedConfig, GuardError, Key, RedstoneFeed, ReflectorFeed};
use soroban_sdk::{Address, Env, Symbol};

pub fn set_admin(env: &Env, admin: &Address) {
    env.storage().instance().set(&Key::Admin, admin);
}

pub fn set_feed(env: &Env, asset: Symbol, config: FeedConfig) -> Result<(), GuardError> {
    let admin: Address = env
        .storage()
        .instance()
        .get(&Key::Admin)
        .ok_or(GuardError::InvalidConfig)?;
    admin.require_auth();
    validate(&config)?;
    env.storage().instance().set(&Key::Feed(asset), &config);
    Ok(())
}

pub fn feed(env: &Env, asset: Symbol) -> Option<FeedConfig> {
    env.storage().instance().get(&Key::Feed(asset))
}

/// Needs enough enabled oracles, each a different contract.
fn validate(config: &FeedConfig) -> Result<(), GuardError> {
    let addresses = [
        match &config.reflector {
            ReflectorFeed::Enabled(address, _, _) => Some(address),
            ReflectorFeed::Disabled => None,
        },
        match &config.redstone {
            RedstoneFeed::Enabled(address, _, _) => Some(address),
            RedstoneFeed::Disabled => None,
        },
        match &config.chainlink {
            ChainlinkFeed::Enabled(address, _, _) => Some(address),
            ChainlinkFeed::Disabled => None,
        },
    ];
    let count = addresses.iter().flatten().count() as u32;
    if config.min_sources == 0 || config.min_sources > count || config.max_spread_bps > 10_000 {
        return Err(GuardError::InvalidConfig);
    }
    for (i, address) in addresses.iter().enumerate() {
        if address.is_some() && addresses[..i].contains(address) {
            return Err(GuardError::InvalidConfig);
        }
    }
    Ok(())
}
