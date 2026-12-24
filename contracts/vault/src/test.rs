use super::*;
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, MockAuth, MockAuthInvoke, MuxedAddress as _},
    vec, IntoVal, Symbol, Vec,
};

// Placeholder operator and conversion settings. Sweep tests replace them.
fn register(env: &Env, owner: &Address) -> Address {
    let unused = || Address::generate(env);
    env.register(
        Vault,
        (
            owner,
            unused(),
            unused(),
            unused(),
            unused(),
            symbol_short!("USDC"),
            Vec::<(Address, Symbol)>::new(env),
        ),
    )
}

struct Fixture {
    env: Env,
    owner: Address,
    payer: Address,
    vault: Address,
    token: Address,
}

impl Fixture {
    fn new() -> Self {
        let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.mock_all_auths();
        let owner = Address::generate(&env);
        let payer = Address::generate(&env);
        let vault = register(&env, &owner);
        let token = env
            .register_stellar_asset_contract_v2(owner.clone())
            .address();
        token::StellarAssetClient::new(&env, &token).mint(&payer, &100);
        Self {
            env,
            owner,
            payer,
            vault,
            token,
        }
    }

    fn deposit(&self) {
        let sac = token::TokenClient::new(&self.env, &self.token);
        let invoice = MuxedAddress::new(&self.vault, 42);
        assert_eq!(invoice.id(), Some(42));
        sac.transfer(&self.payer, &invoice, &100);
        assert_eq!(sac.balance(&self.vault), 100);
    }

    fn client(&self) -> VaultClient<'_> {
        VaultClient::new(&self.env, &self.vault)
    }
}

#[test]
fn deposit_to_muxed_contract() {
    Fixture::new().deposit();
}

#[test]
fn owner_refunds_to_muxed_contract() {
    let f = Fixture::new();
    f.deposit();
    let operator = Address::generate(&f.env);
    let recipient = register(&f.env, &f.owner);
    let destination = MuxedAddress::new(&recipient, 9);
    let client = f.client();
    assert_eq!(client.owner(), f.owner);
    client.set_operator(&operator);
    assert_eq!(client.operator(), Some(operator.clone()));
    client.refund(&f.owner, &f.token, &destination, &40, &42);
    let sac = token::TokenClient::new(&f.env, &f.token);
    assert_eq!(sac.balance(&recipient), 40);
    assert_eq!(sac.balance(&f.vault), 60);
}

#[test]
fn owner_withdraws_from_vault() {
    let f = Fixture::new();
    f.deposit();
    f.client().withdraw(&f.token, &f.payer, &100);
    let sac = token::TokenClient::new(&f.env, &f.token);
    assert_eq!(sac.balance(&f.payer), 100);
    assert_eq!(sac.balance(&f.vault), 0);
}

#[test]
fn rejects_unauthorized_refund() {
    let f = Fixture::new();
    let client = f.client();
    let destination = f.payer.clone();
    assert_eq!(
        client.try_refund(&f.payer, &f.token, &destination, &1, &42),
        Err(Ok(Error::Unauthorized))
    );
    f.env.mock_auths(&[]);
    assert!(client
        .try_refund(&f.owner, &f.token, &destination, &1, &42)
        .is_err());
}

#[test]
fn rejects_nonpositive_amounts() {
    let f = Fixture::new();
    let destination = f.payer.clone();
    for amount in [0, -1] {
        assert_eq!(
            f.client().try_withdraw(&f.token, &destination, &amount),
            Err(Ok(Error::InvalidAmount))
        );
        assert_eq!(
            f.client()
                .try_refund(&f.owner, &f.token, &destination, &amount, &42),
            Err(Ok(Error::InvalidAmount))
        );
    }
}

#[contract]
struct MockGuard;

#[contractimpl]
impl MockGuard {
    pub fn quote(
        from: Symbol,
        _to: Symbol,
        amount_in: i128,
        _decimals_in: u32,
        _decimals_out: u32,
    ) -> Result<i128, Error> {
        if from == symbol_short!("REJECT") {
            return Err(Error::InvalidAmount);
        }
        Ok(amount_in)
    }
}

#[contract]
struct MockRouter;

#[contractimpl]
impl MockRouter {
    pub fn __constructor(env: Env, output: i128) {
        env.storage()
            .instance()
            .set(&symbol_short!("output"), &output);
    }

    pub fn router_get_amounts_out(env: Env, amount_in: i128, _path: Vec<Address>) -> Vec<i128> {
        vec![
            &env,
            amount_in,
            env.storage()
                .instance()
                .get(&symbol_short!("output"))
                .unwrap(),
        ]
    }

    pub fn router_pair_for(env: Env, _token_a: Address, _token_b: Address) -> Address {
        env.current_contract_address()
    }

    pub fn swap_exact_tokens_for_tokens(
        env: Env,
        amount_in: i128,
        amount_out_min: i128,
        path: Vec<Address>,
        to: Address,
        deadline: u64,
    ) -> Vec<i128> {
        to.require_auth();
        assert_eq!(deadline, env.ledger().timestamp() + 300);
        assert_eq!(amount_out_min, 99);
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

fn setup_sweep(f: &Fixture, asset: Symbol, pool_out: i128) -> (Address, Vec<Address>) {
    f.deposit();
    let client = f.client();
    let guard = f.env.register(MockGuard, ());
    let router = f.env.register(MockRouter, (pool_out,));
    let settlement = f
        .env
        .register_stellar_asset_contract_v2(f.owner.clone())
        .address();
    token::StellarAssetClient::new(&f.env, &settlement).mint(&router, &pool_out);
    client.set_operator(&f.payer);
    client.set_price_guard(&guard);
    client.set_router(&router);
    client.set_token_key(&f.token, &asset);
    client.set_settlement(&settlement, &symbol_short!("USDC"));
    let path = vec![&f.env, f.token.clone(), settlement.clone()];
    (settlement, path)
}

#[test]
fn operator_sweeps_with_real_nested_contract_authorization() {
    let f = Fixture::new();
    let (settlement, path) = setup_sweep(&f, symbol_short!("XLM"), 99);
    let client = f.client();
    let auth = MockAuth {
        address: &f.payer,
        invoke: &MockAuthInvoke {
            contract: &f.vault,
            fn_name: "sweep",
            args: (&f.payer, &f.token, 100i128, &path).into_val(&f.env),
            sub_invokes: &[],
        },
    };
    assert_eq!(
        client
            .mock_auths(&[auth])
            .sweep(&f.payer, &f.token, &100, &path),
        99
    );
    assert_eq!(
        token::TokenClient::new(&f.env, &f.token).balance(&f.vault),
        0
    );
    assert_eq!(
        token::TokenClient::new(&f.env, &settlement).balance(&f.vault),
        99
    );
}

#[test]
fn blocks_pool_quotes_outside_allowed_deviation() {
    for pool_out in [98, 500] {
        let f = Fixture::new();
        let (_, path) = setup_sweep(&f, symbol_short!("XLM"), pool_out);
        let client = f.client();
        let preview = client.guard_check(&f.token, &100, &path);
        assert_eq!(preview.min_out, 99);
        assert_eq!(preview.pool_out, pool_out);
        assert!(!preview.ok);
        assert_eq!(
            client.try_sweep(&f.owner, &f.token, &100, &path),
            Err(Ok(Error::PoolPriceDeviates))
        );
        assert_eq!(
            token::TokenClient::new(&f.env, &f.token).balance(&f.vault),
            100
        );
    }
}

#[test]
fn maps_price_guard_rejection_and_checks_caller() {
    let f = Fixture::new();
    let (_, path) = setup_sweep(&f, symbol_short!("REJECT"), 99);
    let client = f.client();
    assert_eq!(
        client.try_sweep(&Address::generate(&f.env), &f.token, &100, &path),
        Err(Ok(Error::Unauthorized))
    );
    assert_eq!(
        client.try_sweep(&f.owner, &f.token, &100, &path),
        Err(Ok(Error::PriceGuardRejected))
    );
}

#[test]
fn constructor_configures_a_vault_without_the_owner_signing() {
    let f = Fixture::new();
    f.env.mock_auths(&[]);
    let operator = Address::generate(&f.env);
    let guard = f.env.register(MockGuard, ());
    let router = f.env.register(MockRouter, (99i128,));
    let settlement = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env))
        .address();
    let keys = vec![&f.env, (f.token.clone(), symbol_short!("XLM"))];
    let vault = f.env.register(
        Vault,
        (
            &f.owner,
            &operator,
            &guard,
            &router,
            &settlement,
            symbol_short!("USDC"),
            keys,
        ),
    );
    let client = VaultClient::new(&f.env, &vault);
    assert_eq!(client.owner(), f.owner);
    assert_eq!(client.operator(), Some(operator));
    let path = vec![&f.env, f.token.clone(), settlement];
    assert!(client.guard_check(&f.token, &100, &path).ok);
}

#[test]
fn operator_can_neither_withdraw_nor_refund() {
    let f = Fixture::new();
    f.deposit();
    let operator = Address::generate(&f.env);
    let client = f.client();
    client.set_operator(&operator);
    let withdraw = MockAuth {
        address: &operator,
        invoke: &MockAuthInvoke {
            contract: &f.vault,
            fn_name: "withdraw",
            args: (&f.token, &operator, 100i128).into_val(&f.env),
            sub_invokes: &[],
        },
    };
    assert!(client
        .mock_auths(&[withdraw])
        .try_withdraw(&f.token, &operator, &100)
        .is_err());
    // Even with every signature granted, the operator is not an allowed refund caller.
    f.env.mock_all_auths();
    assert_eq!(
        client.try_refund(&operator, &f.token, &operator, &100, &42),
        Err(Ok(Error::Unauthorized))
    );
    // Nor can it name the owner as the caller without the owner's signature.
    let refund = MockAuth {
        address: &operator,
        invoke: &MockAuthInvoke {
            contract: &f.vault,
            fn_name: "refund",
            args: (&f.owner, &f.token, &operator, 100i128, 42u64).into_val(&f.env),
            sub_invokes: &[],
        },
    };
    assert!(client
        .mock_auths(&[refund])
        .try_refund(&f.owner, &f.token, &operator, &100, &42)
        .is_err());
    assert_eq!(
        token::TokenClient::new(&f.env, &f.token).balance(&f.vault),
        100
    );
}
