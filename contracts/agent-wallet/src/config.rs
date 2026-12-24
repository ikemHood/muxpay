//! Who owns the wallet, which key the agent signs with, whom it may pay and whether it is paused.

use crate::types::Key;
use soroban_sdk::{Address, BytesN, Env};

pub fn init(env: &Env, owner: &Address, agent: &BytesN<32>) {
    env.storage().instance().set(&Key::Owner, owner);
    env.storage().instance().set(&Key::Agent, agent);
    extend_ttl(env);
}

pub fn extend_ttl(env: &Env) {
    let max = env.storage().max_ttl();
    env.storage().instance().extend_ttl(max / 2, max);
}

pub fn require_owner(env: &Env) {
    owner(env).require_auth();
    extend_ttl(env);
}

pub fn owner(env: &Env) -> Address {
    env.storage().instance().get(&Key::Owner).unwrap()
}

pub fn agent(env: &Env) -> BytesN<32> {
    env.storage().instance().get(&Key::Agent).unwrap()
}

pub fn set_agent(env: &Env, agent: &BytesN<32>) {
    require_owner(env);
    env.storage().instance().set(&Key::Agent, agent);
}

pub fn allow_merchant(env: &Env, merchant: Address) {
    require_owner(env);
    env.storage()
        .instance()
        .set(&Key::Merchant(merchant), &true);
}

pub fn remove_merchant(env: &Env, merchant: Address) {
    require_owner(env);
    env.storage().instance().remove(&Key::Merchant(merchant));
}

pub fn is_allowed(env: &Env, merchant: Address) -> bool {
    env.storage().instance().has(&Key::Merchant(merchant))
}

pub fn set_paused(env: &Env, paused: bool) {
    require_owner(env);
    env.storage().instance().set(&Key::Paused, &paused);
}

pub fn paused(env: &Env) -> bool {
    env.storage().instance().get(&Key::Paused).unwrap_or(false)
}
