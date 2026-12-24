//! Storage keys, errors and the budget an owner sets for a token.

use soroban_sdk::{contracterror, contracttype, Address};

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
pub(crate) enum Key {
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
