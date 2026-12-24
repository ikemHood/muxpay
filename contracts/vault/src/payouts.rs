//! Money leaving the vault: withdrawals and refunds, both signed by the owner.

use crate::{
    config,
    types::{Error, Refund, Withdraw},
};
use soroban_sdk::{token, Address, Env, MuxedAddress};

pub fn withdraw(env: &Env, token: Address, to: MuxedAddress, amount: i128) -> Result<(), Error> {
    config::require_owner(env)?;
    transfer(env, &token, &to, amount)?;
    Withdraw {
        token,
        to: to.address(),
        amount,
    }
    .publish(env);
    Ok(())
}

pub fn refund(
    env: &Env,
    caller: Address,
    token: Address,
    to: MuxedAddress,
    amount: i128,
    invoice_id: u64,
) -> Result<(), Error> {
    // Owner only: a refund can send any amount to any address.
    if caller != config::owner(env)? {
        return Err(Error::Unauthorized);
    }
    caller.require_auth();
    transfer(env, &token, &to, amount)?;
    Refund {
        invoice_id,
        token,
        to: to.address(),
        amount,
    }
    .publish(env);
    Ok(())
}

fn transfer(env: &Env, token: &Address, to: &MuxedAddress, amount: i128) -> Result<(), Error> {
    if amount <= 0 {
        return Err(Error::InvalidAmount);
    }
    token::TokenClient::new(env, token).transfer(&env.current_contract_address(), to, &amount);
    Ok(())
}
