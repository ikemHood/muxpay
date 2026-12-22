#![no_std]
//! Holds pooled token balances for muxed invoice addresses.
//! Converts treasury balances through a configured router and price guard.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env,
    MuxedAddress,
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
    pub fn __constructor(env: Env, owner: Address) {
        env.storage().instance().set(&Key::Owner, &owner);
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
        if caller != Self::owner(env.clone())?
            && Self::operator(env.clone()) != Some(caller.clone())
        {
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
