#![no_std]

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    symbol_short, token, Address, BytesN, Env, MuxedAddress, TryFromVal, Vec,
};

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    BudgetExceeded = 1,
    MerchantNotAllowed = 2,
    NotAllowed = 3,
    Paused = 4,
    NoBudget = 5,
}

#[contracttype]
enum Key {
    Owner,
    Agent,
    Budget(Address),
    Merchant(Address),
    Paused,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Budget {
    pub limit: i128,
    pub period_secs: u64,
    pub spent: i128,
    pub remaining: i128,
    pub resets_at: u64,
}

#[contract]
pub struct AgentWallet;

fn extend(env: &Env) {
    let max = env.storage().max_ttl();
    env.storage().instance().extend_ttl(max / 2, max);
}

fn admin(env: &Env) {
    AgentWallet::owner(env.clone()).require_auth();
    extend(env);
}

#[contractimpl]
impl AgentWallet {
    pub fn __constructor(env: Env, owner: Address, agent: BytesN<32>) {
        env.storage().instance().set(&Key::Owner, &owner);
        env.storage().instance().set(&Key::Agent, &agent);
        extend(&env);
    }

    pub fn owner(env: Env) -> Address {
        env.storage().instance().get(&Key::Owner).unwrap()
    }

    pub fn agent(env: Env) -> BytesN<32> {
        env.storage().instance().get(&Key::Agent).unwrap()
    }

    pub fn set_agent(env: Env, agent: BytesN<32>) {
        admin(&env);
        env.storage().instance().set(&Key::Agent, &agent);
    }

    pub fn budget(env: Env, token: Address) -> Option<Budget> {
        let mut budget: Budget = env.storage().instance().get(&Key::Budget(token))?;
        let now = env.ledger().timestamp();
        if now >= budget.resets_at {
            budget.spent = 0;
            budget.remaining = budget.limit;
            budget.resets_at = now.saturating_add(budget.period_secs);
        }
        Some(budget)
    }

    pub fn set_budget(
        env: Env,
        token: Address,
        limit: i128,
        period_secs: u64,
    ) -> Result<(), Error> {
        admin(&env);
        if limit < 0 || period_secs == 0 {
            return Err(Error::NotAllowed);
        }
        let now = env.ledger().timestamp();
        let previous = Self::budget(env.clone(), token.clone());
        let spent = previous.as_ref().map_or(0, |budget| budget.spent);
        let resets_at = previous.map_or(now.saturating_add(period_secs), |budget| budget.resets_at);
        let budget = Budget {
            limit,
            period_secs,
            spent,
            remaining: (limit - spent).max(0),
            resets_at,
        };
        env.storage().instance().set(&Key::Budget(token), &budget);
        Ok(())
    }

    pub fn allow_merchant(env: Env, merchant: Address) {
        admin(&env);
        env.storage()
            .instance()
            .set(&Key::Merchant(merchant), &true);
    }

    pub fn remove_merchant(env: Env, merchant: Address) {
        admin(&env);
        env.storage().instance().remove(&Key::Merchant(merchant));
    }

    pub fn is_allowed(env: Env, merchant: Address) -> bool {
        env.storage().instance().has(&Key::Merchant(merchant))
    }

    pub fn set_paused(env: Env, paused: bool) {
        admin(&env);
        env.storage().instance().set(&Key::Paused, &paused);
    }

    pub fn paused(env: Env) -> bool {
        env.storage().instance().get(&Key::Paused).unwrap_or(false)
    }

    pub fn withdraw(env: Env, token: Address, to: MuxedAddress, amount: i128) -> Result<(), Error> {
        admin(&env);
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
        env.crypto().ed25519_verify(
            &Self::agent(env.clone()),
            &signature_payload.into(),
            &signature,
        );
        if Self::paused(env.clone()) {
            return Err(Error::Paused);
        }
        if auth_contexts.is_empty() {
            return Err(Error::NotAllowed);
        }
        let wallet = env.current_contract_address();
        for context in auth_contexts {
            let Context::Contract(call) = context else {
                return Err(Error::NotAllowed);
            };
            if call.contract == wallet
                || call.fn_name != symbol_short!("transfer")
                || call.args.len() != 3
            {
                return Err(Error::NotAllowed);
            }
            let from = Address::try_from_val(&env, &call.args.get_unchecked(0))
                .map_err(|_| Error::NotAllowed)?;
            let to = MuxedAddress::try_from_val(&env, &call.args.get_unchecked(1))
                .map_err(|_| Error::NotAllowed)?;
            let amount = i128::try_from_val(&env, &call.args.get_unchecked(2))
                .map_err(|_| Error::NotAllowed)?;
            if from != wallet || amount <= 0 {
                return Err(Error::NotAllowed);
            }
            if !Self::is_allowed(env.clone(), to.address()) {
                return Err(Error::MerchantNotAllowed);
            }
            let mut budget =
                Self::budget(env.clone(), call.contract.clone()).ok_or(Error::NoBudget)?;
            budget.spent = budget
                .spent
                .checked_add(amount)
                .filter(|spent| *spent <= budget.limit)
                .ok_or(Error::BudgetExceeded)?;
            budget.remaining = budget.limit - budget.spent;
            env.storage()
                .instance()
                .set(&Key::Budget(call.contract), &budget);
        }
        extend(&env);
        Ok(())
    }
}

#[cfg(test)]
mod test;
