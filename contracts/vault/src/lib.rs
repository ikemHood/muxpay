#![no_std]
//! Holds pooled token balances for muxed invoice addresses.
//! Converts treasury balances through a configured router and price guard.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env,
    MuxedAddress, Symbol, Vec,
};

#[contracttype]
enum Key {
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

mod sweep;
pub use sweep::{SweepPreview, Swept};

#[contract]
pub struct Vault;

#[contractimpl]
impl Vault {
    // Everything is set at deployment, so whoever pays for a merchant's vault never needs the
    // merchant's signature. Later changes go through the owner-only setters.
    #[allow(clippy::too_many_arguments)]
    pub fn __constructor(
        env: Env,
        owner: Address,
        operator: Address,
        price_guard: Address,
        router: Address,
        settlement: Address,
        settlement_key: Symbol,
        token_keys: Vec<(Address, Symbol)>,
    ) {
        let storage = env.storage().instance();
        storage.set(&Key::Owner, &owner);
        storage.set(&Key::Operator, &operator);
        storage.set(&Key::PriceGuard, &price_guard);
        storage.set(&Key::Router, &router);
        for (token, key) in token_keys {
            storage.set(&Key::TokenKey(token), &key);
        }
        storage.set(&Key::TokenKey(settlement.clone()), &settlement_key);
        storage.set(&Key::Settlement, &settlement);
    }

    pub fn owner(env: Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&Key::Owner)
            .ok_or(Error::MissingOwner)
    }

    pub fn set_operator(env: Env, operator: Address) -> Result<(), Error> {
        Self::owner(env.clone())?.require_auth();
        env.storage().instance().set(&Key::Operator, &operator);
        Ok(())
    }

    pub fn operator(env: Env) -> Option<Address> {
        env.storage().instance().get(&Key::Operator)
    }

    pub fn withdraw(env: Env, token: Address, to: MuxedAddress, amount: i128) -> Result<(), Error> {
        Self::owner(env.clone())?.require_auth();
        transfer(&env, &token, &to, amount)?;
        Withdraw {
            token,
            to: to.address(),
            amount,
        }
        .publish(&env);
        Ok(())
    }

    pub fn refund(
        env: Env,
        caller: Address,
        token: Address,
        to: MuxedAddress,
        amount: i128,
        invoice_id: u64,
    ) -> Result<(), Error> {
        // Owner only: a refund can send any amount to any address.
        if caller != Self::owner(env.clone())? {
            return Err(Error::Unauthorized);
        }
        caller.require_auth();
        transfer(&env, &token, &to, amount)?;
        Refund {
            invoice_id,
            token,
            to: to.address(),
            amount,
        }
        .publish(&env);
        Ok(())
    }
}

fn transfer(env: &Env, token: &Address, to: &MuxedAddress, amount: i128) -> Result<(), Error> {
    if amount <= 0 {
        return Err(Error::InvalidAmount);
    }
    token::TokenClient::new(env, token).transfer(&env.current_contract_address(), to, &amount);
    Ok(())
}

#[cfg(test)]
mod test;
