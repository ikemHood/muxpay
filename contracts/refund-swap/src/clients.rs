//! The parts of the vault and the Soroswap router that a refund calls.

use crate::types::Preview;
use soroban_sdk::{contractclient, Address, MuxedAddress, Vec};

#[allow(dead_code)]
#[contractclient(name = "VaultClient")]
pub trait Vault {
    fn guard_check(token_in: Address, amount_in: i128, path: Vec<Address>) -> Preview;
    fn refund(caller: Address, token: Address, to: MuxedAddress, amount: i128, invoice_id: u64);
}

#[allow(dead_code)]
#[contractclient(name = "RouterClient")]
pub trait Router {
    fn router_pair_for(token_a: Address, token_b: Address) -> Address;
    fn swap_exact_tokens_for_tokens(
        amount_in: i128,
        amount_out_min: i128,
        path: Vec<Address>,
        to: Address,
        deadline: u64,
    ) -> Vec<i128>;
}
