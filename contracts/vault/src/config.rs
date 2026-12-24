//! Who controls the vault and how it converts. Only the owner can change these.

use crate::types::{Error, Key};
use soroban_sdk::{Address, Env, IntoVal, Symbol, TryFromVal, Val, Vec};

pub const BPS: u32 = 10_000;
const DEFAULT_SLIPPAGE_BPS: u32 = 100;

pub struct Settings {
    pub owner: Address,
    pub operator: Address,
    pub price_guard: Address,
    pub router: Address,
    pub settlement: Address,
    pub settlement_key: Symbol,
    pub token_keys: Vec<(Address, Symbol)>,
}

pub fn init(env: &Env, settings: Settings) {
    let storage = env.storage().instance();
    storage.set(&Key::Owner, &settings.owner);
    storage.set(&Key::Operator, &settings.operator);
    storage.set(&Key::PriceGuard, &settings.price_guard);
    storage.set(&Key::Router, &settings.router);
    for (token, key) in settings.token_keys {
        storage.set(&Key::TokenKey(token), &key);
    }
    storage.set(
        &Key::TokenKey(settings.settlement.clone()),
        &settings.settlement_key,
    );
    storage.set(&Key::Settlement, &settings.settlement);
}

pub fn owner(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&Key::Owner)
        .ok_or(Error::MissingOwner)
}

pub fn require_owner(env: &Env) -> Result<(), Error> {
    owner(env)?.require_auth();
    Ok(())
}

pub fn operator(env: &Env) -> Option<Address> {
    env.storage().instance().get(&Key::Operator)
}

/// Reads a setting that conversions cannot work without.
pub fn required<T: TryFromVal<Env, Val>>(env: &Env, key: &Key) -> Result<T, Error> {
    env.storage()
        .instance()
        .get(key)
        .ok_or(Error::MissingConfig)
}

/// Changes one setting, if the owner signed.
pub fn set<T: IntoVal<Env, Val>>(env: &Env, key: &Key, value: &T) -> Result<(), Error> {
    require_owner(env)?;
    env.storage().instance().set(key, value);
    Ok(())
}

pub fn set_settlement(env: &Env, token: Address, asset_key: Symbol) -> Result<(), Error> {
    set(env, &Key::TokenKey(token.clone()), &asset_key)?;
    env.storage().instance().set(&Key::Settlement, &token);
    Ok(())
}

pub fn set_max_slippage_bps(env: &Env, bps: u32) -> Result<(), Error> {
    require_owner(env)?;
    if bps >= BPS {
        return Err(Error::InvalidSlippage);
    }
    env.storage().instance().set(&Key::Slippage, &bps);
    Ok(())
}

pub fn slippage_bps(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&Key::Slippage)
        .unwrap_or(DEFAULT_SLIPPAGE_BPS)
}
