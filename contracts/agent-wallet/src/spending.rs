//! Decides what the agent's signature may do: transfers to approved merchants, within budget.

use crate::{budget, config, types::Error};
use soroban_sdk::{
    auth::Context, crypto::Hash, symbol_short, Address, BytesN, Env, MuxedAddress, TryFromVal, Vec,
};

pub fn check(
    env: &Env,
    payload: Hash<32>,
    signature: &BytesN<64>,
    contexts: Vec<Context>,
) -> Result<(), Error> {
    env.crypto()
        .ed25519_verify(&config::agent(env), &payload.into(), signature);
    if config::paused(env) {
        return Err(Error::Paused);
    }
    if contexts.is_empty() {
        return Err(Error::NotAllowed);
    }
    for context in contexts {
        let transfer = Transfer::parse(env, context)?;
        if !config::is_allowed(env, transfer.merchant) {
            return Err(Error::MerchantNotAllowed);
        }
        budget::spend(env, transfer.token, transfer.amount)?;
    }
    config::extend_ttl(env);
    Ok(())
}

struct Transfer {
    token: Address,
    merchant: Address,
    amount: i128,
}

impl Transfer {
    /// Accepts only a positive token transfer out of this wallet.
    fn parse(env: &Env, context: Context) -> Result<Self, Error> {
        let wallet = env.current_contract_address();
        let Context::Contract(call) = context else {
            return Err(Error::NotAllowed);
        };
        if call.contract == wallet
            || call.fn_name != symbol_short!("transfer")
            || call.args.len() != 3
        {
            return Err(Error::NotAllowed);
        }
        let from = Address::try_from_val(env, &call.args.get_unchecked(0))
            .map_err(|_| Error::NotAllowed)?;
        let to = MuxedAddress::try_from_val(env, &call.args.get_unchecked(1))
            .map_err(|_| Error::NotAllowed)?;
        let amount =
            i128::try_from_val(env, &call.args.get_unchecked(2)).map_err(|_| Error::NotAllowed)?;
        if from != wallet || amount <= 0 {
            return Err(Error::NotAllowed);
        }
        Ok(Self {
            token: call.contract,
            merchant: to.address(),
            amount,
        })
    }
}
