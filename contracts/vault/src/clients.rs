//! The parts of the price guard and the Soroswap router that the vault calls.

use soroban_sdk::{contractclient, Address, Symbol, Vec};

#[allow(dead_code)]
#[contractclient(name = "GuardClient")]
pub trait Guard {
    fn quote(
        from: Symbol,
        to: Symbol,
        amount_in: i128,
        decimals_in: u32,
        decimals_out: u32,
    ) -> i128;
}

#[allow(dead_code)]
#[contractclient(name = "RouterClient")]
pub trait Router {
    fn router_get_amounts_out(amount_in: i128, path: Vec<Address>) -> Vec<i128>;
    fn router_pair_for(token_a: Address, token_b: Address) -> Address;
    fn swap_exact_tokens_for_tokens(
        amount_in: i128,
        amount_out_min: i128,
        path: Vec<Address>,
        to: Address,
        deadline: u64,
    ) -> Vec<i128>;
}
