use super::*;
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    token, vec, IntoVal, Symbol, Vec,
};

#[contract]
struct MockGuard;

#[contractimpl]
impl MockGuard {
    pub fn quote(_from: Symbol, _to: Symbol, amount_in: i128, _d_in: u32, _d_out: u32) -> i128 {
        amount_in
    }
}

#[contract]
struct MockRouter;

#[contractimpl]
impl MockRouter {
    pub fn __constructor(env: Env, output: i128) {
        env.storage().instance().set(&symbol_short!("out"), &output);
    }

    pub fn router_get_amounts_out(env: Env, amount_in: i128, _path: Vec<Address>) -> Vec<i128> {
        let output = env.storage().instance().get(&symbol_short!("out")).unwrap();
        vec![&env, amount_in, output]
    }

    pub fn router_pair_for(env: Env, _token_a: Address, _token_b: Address) -> Address {
        env.current_contract_address()
    }

    pub fn swap_exact_tokens_for_tokens(
        env: Env,
        amount_in: i128,
        _amount_out_min: i128,
        path: Vec<Address>,
        to: Address,
        _deadline: u64,
    ) -> Vec<i128> {
        to.require_auth();
        let pair = env.current_contract_address();
        token::TokenClient::new(&env, &path.first().unwrap()).transfer(&to, &pair, &amount_in);
        let amounts = Self::router_get_amounts_out(env.clone(), amount_in, path.clone());
        token::TokenClient::new(&env, &path.last().unwrap()).transfer(
            &pair,
            &to,
            &amounts.last().unwrap(),
        );
        amounts
    }
}

struct Fixture {
    env: Env,
    owner: Address,
    customer: Address,
    vault: Address,
    dollars: Address,
    xlm: Address,
    swap: Address,
}

/// A real vault holding 150 dollars, and a pool that pays `pool_out` XLM.
fn fixture(pool_out: i128) -> Fixture {
    let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let token = || {
        env.register_stellar_asset_contract_v2(Address::generate(&env))
            .address()
    };
    let (dollars, xlm) = (token(), token());
    let guard = env.register(MockGuard, ());
    let router = env.register(MockRouter, (pool_out,));
    let vault = env.register(
        vault::Vault,
        (
            &owner,
            Address::generate(&env),
            guard,
            &router,
            &dollars,
            symbol_short!("USDC"),
            vec![&env, (xlm.clone(), symbol_short!("XLM"))],
        ),
    );
    token::StellarAssetClient::new(&env, &dollars).mint(&vault, &150);
    token::StellarAssetClient::new(&env, &xlm).mint(&router, &pool_out);
    let swap = env.register(RefundSwap, (&router,));
    Fixture {
        customer: Address::generate(&env),
        env,
        owner,
        vault,
        dollars,
        xlm,
        swap,
    }
}

impl Fixture {
    fn balance(&self, token: &Address, of: &Address) -> i128 {
        token::TokenClient::new(&self.env, token).balance(of)
    }

    /// Calls refund with only the signatures one account would give in its wallet.
    fn refund_signed_by(&self, signer: &Address, claimed_owner: &Address) -> Option<i128> {
        let vault_refund = MockAuthInvoke {
            contract: &self.vault,
            fn_name: "refund",
            args: (claimed_owner, &self.dollars, &self.swap, 100i128, 7u64).into_val(&self.env),
            sub_invokes: &[],
        };
        let auth = MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract: &self.swap,
                fn_name: "refund",
                args: (
                    claimed_owner,
                    &self.vault,
                    &self.dollars,
                    100i128,
                    &self.xlm,
                    &self.customer,
                    7u64,
                )
                    .into_val(&self.env),
                sub_invokes: &[vault_refund],
            },
        };
        RefundSwapClient::new(&self.env, &self.swap)
            .mock_auths(&[auth])
            .try_refund(
                claimed_owner,
                &self.vault,
                &self.dollars,
                &100,
                &self.xlm,
                &self.customer,
                &7,
            )
            .ok()
            .and_then(Result::ok)
    }
}

#[test]
fn swaps_the_proceeds_back_and_pays_the_customer() {
    let f = fixture(99);
    assert_eq!(f.refund_signed_by(&f.owner, &f.owner), Some(99));
    assert_eq!(f.balance(&f.xlm, &f.customer), 99);
    assert_eq!(f.balance(&f.dollars, &f.vault), 50);
    assert_eq!(f.balance(&f.dollars, &f.swap), 0);
    assert_eq!(f.balance(&f.xlm, &f.swap), 0);
}

#[test]
fn only_the_vault_owner_can_refund() {
    let f = fixture(99);
    let thief = Address::generate(&f.env);
    assert_eq!(f.refund_signed_by(&thief, &thief), None);
    assert_eq!(f.refund_signed_by(&thief, &f.owner), None);
    assert_eq!(f.balance(&f.dollars, &f.vault), 150);
}

#[test]
fn moves_nothing_when_the_pool_price_is_unfair() {
    for pool_out in [98, 500] {
        let f = fixture(pool_out);
        assert_eq!(
            RefundSwapClient::new(&f.env, &f.swap).try_refund(
                &f.owner,
                &f.vault,
                &f.dollars,
                &100,
                &f.xlm,
                &f.customer,
                &7
            ),
            Err(Ok(Error::PoolPriceDeviates))
        );
        assert_eq!(f.balance(&f.dollars, &f.vault), 150);
        assert_eq!(f.balance(&f.xlm, &f.customer), 0);
    }
}
