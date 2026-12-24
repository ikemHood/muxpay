#![no_std]
//! Refunds a converted sale in the token the customer paid with.
//! Takes the sale's proceeds from the merchant's vault, swaps them back and pays the customer,
//! all in one transaction signed by the vault's owner. It never holds a balance between calls.
//!
//! The work happens in `refund`.

use soroban_sdk::{contract, contractimpl, Address, Env};

mod clients;
mod refund;
mod types;

pub use types::{Error, Preview, SwapRefund};

#[contract]
pub struct RefundSwap;

#[contractimpl]
impl RefundSwap {
    pub fn __constructor(env: Env, router: Address) {
        refund::set_router(&env, &router);
    }

    pub fn router(env: Env) -> Result<Address, Error> {
        refund::router(&env)
    }

    /// Spends exactly `amount_in` from the vault and returns what the customer received.
    #[allow(clippy::too_many_arguments)]
    pub fn refund(
        env: Env,
        owner: Address,
        vault: Address,
        token_in: Address,
        amount_in: i128,
        token_out: Address,
        to: Address,
        invoice_id: u64,
    ) -> Result<i128, Error> {
        refund::refund(
            &env,
            refund::Sale {
                owner,
                vault,
                token_in,
                amount_in,
                token_out,
                to,
                invoice_id,
            },
        )
    }
}

#[cfg(test)]
mod test;
