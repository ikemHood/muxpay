#![no_std]
//! A wallet an AI agent can spend from, within limits its owner sets.
//!
//! The work happens in:
//! - `config`: owner, agent key, approved merchants and pausing
//! - `budget`: spending limits per token
//! - `spending`: what the agent's signature is allowed to do

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    token, Address, BytesN, Env, MuxedAddress, Vec,
};

mod budget;
mod config;
mod spending;
mod types;

pub use types::{Budget, Error};

#[contract]
pub struct AgentWallet;

#[contractimpl]
impl AgentWallet {
    pub fn __constructor(env: Env, owner: Address, agent: BytesN<32>) {
        config::init(&env, &owner, &agent);
    }

    pub fn owner(env: Env) -> Address {
        config::owner(&env)
    }

    pub fn agent(env: Env) -> BytesN<32> {
        config::agent(&env)
    }

    pub fn set_agent(env: Env, agent: BytesN<32>) {
        config::set_agent(&env, &agent);
    }

    pub fn budget(env: Env, token: Address) -> Option<Budget> {
        budget::get(&env, token)
    }

    pub fn set_budget(
        env: Env,
        token: Address,
        limit: i128,
        period_secs: u64,
    ) -> Result<(), Error> {
        budget::set(&env, token, limit, period_secs)
    }

    pub fn allow_merchant(env: Env, merchant: Address) {
        config::allow_merchant(&env, merchant);
    }

    pub fn remove_merchant(env: Env, merchant: Address) {
        config::remove_merchant(&env, merchant);
    }

    pub fn is_allowed(env: Env, merchant: Address) -> bool {
        config::is_allowed(&env, merchant)
    }

    pub fn set_paused(env: Env, paused: bool) {
        config::set_paused(&env, paused);
    }

    pub fn paused(env: Env) -> bool {
        config::paused(&env)
    }

    pub fn withdraw(env: Env, token: Address, to: MuxedAddress, amount: i128) -> Result<(), Error> {
        config::require_owner(&env);
        if amount <= 0 {
            return Err(Error::NotAllowed);
        }
        token::TokenClient::new(&env, &token).transfer(
            &env.current_contract_address(),
            &to,
            &amount,
        );
        Ok(())
    }
}

#[contractimpl]
impl CustomAccountInterface for AgentWallet {
    type Signature = BytesN<64>;
    type Error = Error;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: Self::Signature,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Error> {
        spending::check(&env, signature_payload, &signature, auth_contexts)
    }
}

#[cfg(test)]
mod test;
