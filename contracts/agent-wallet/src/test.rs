use super::*;
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{
    auth::ContractContext,
    symbol_short,
    testutils::{Address as _, Ledger},
    vec, IntoVal, TryFromVal,
};

struct Fixture {
    env: Env,
    wallet: Address,
    token: Address,
    merchant: Address,
    other: Address,
    key: SigningKey,
}

impl Fixture {
    fn new() -> Self {
        let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        let key = SigningKey::from_bytes(&[15; 32]);
        let owner = Address::generate(&env);
        let token = env
            .register_stellar_asset_contract_v2(owner.clone())
            .address();
        let wallet = env.register(
            AgentWallet,
            (
                &owner,
                BytesN::from_array(&env, &key.verifying_key().to_bytes()),
            ),
        );
        let merchant = Address::generate(&env);
        let other = Address::generate(&env);
        let client = AgentWalletClient::new(&env, &wallet);
        client.mock_all_auths().allow_merchant(&merchant);
        client.mock_all_auths().set_budget(&token, &100, &60);
        Self {
            env,
            wallet,
            token,
            merchant,
            other,
            key,
        }
    }

    fn client(&self) -> AgentWalletClient<'_> {
        AgentWalletClient::new(&self.env, &self.wallet)
    }

    fn mux(&self, address: &Address) -> MuxedAddress {
        use soroban_sdk::xdr::{MuxedContract, ScAddress, ScVal};
        let ScVal::Address(ScAddress::Contract(contract_id)) = address.into() else {
            panic!("expected contract");
        };
        let value = ScVal::Address(ScAddress::MuxedContract(MuxedContract {
            contract_id,
            id: 8,
        }));
        MuxedAddress::try_from_val(&self.env, &value).unwrap()
    }

    fn transfer(&self, token: &Address, to: &MuxedAddress, amount: i128) -> Context {
        Context::Contract(ContractContext {
            contract: token.clone(),
            fn_name: symbol_short!("transfer"),
            args: (&self.wallet, to, amount).into_val(&self.env),
        })
    }

    fn check(&self, contexts: Vec<Context>) -> Result<(), Result<Error, soroban_sdk::InvokeError>> {
        self.check_with(&self.key, contexts)
    }

    fn check_with(
        &self,
        key: &SigningKey,
        contexts: Vec<Context>,
    ) -> Result<(), Result<Error, soroban_sdk::InvokeError>> {
        let payload = [7; 32];
        let signature = BytesN::from_array(&self.env, &key.sign(&payload).to_bytes());
        self.env.try_invoke_contract_check_auth(
            &self.wallet,
            &BytesN::from_array(&self.env, &payload),
            signature.to_val(),
            &contexts,
        )
    }
}

#[test]
fn allowed_muxed_transfer_and_window() {
    let f = Fixture::new();
    let to = f.mux(&f.merchant);
    let first = f.transfer(&f.token, &to, 60);
    assert_eq!(f.check(vec![&f.env, first]), Ok(()));
    assert_eq!(f.client().budget(&f.token).unwrap().remaining, 40);
    let second = f.transfer(&f.token, &to, 50);
    assert_eq!(
        f.check(vec![&f.env, second.clone()]),
        Err(Ok(Error::BudgetExceeded))
    );
    f.client().mock_all_auths().set_budget(&f.token, &120, &60);
    assert_eq!(f.client().budget(&f.token).unwrap().spent, 60);
    assert_eq!(f.check(vec![&f.env, second.clone()]), Ok(()));
    f.env.ledger().with_mut(|ledger| ledger.timestamp = 60);
    assert_eq!(f.client().budget(&f.token).unwrap().spent, 0);
    assert_eq!(f.check(vec![&f.env, second]), Ok(()));
}

#[test]
fn changing_the_limit_keeps_what_was_spent() {
    let f = Fixture::new();
    let context = f.transfer(&f.token, &f.mux(&f.merchant), 60);
    assert_eq!(f.check(vec![&f.env, context]), Ok(()));
    f.env.mock_all_auths();
    f.client().set_budget(&f.token, &50, &60);
    let budget = f.client().budget(&f.token).unwrap();
    assert_eq!((budget.spent, budget.remaining), (60, 0));
    let context = f.transfer(&f.token, &f.mux(&f.merchant), 1);
    assert_eq!(
        f.check(vec![&f.env, context]),
        Err(Ok(Error::BudgetExceeded))
    );
}

#[test]
fn contexts_accumulate_atomically() {
    let f = Fixture::new();
    let to = f.mux(&f.merchant);
    let first = f.transfer(&f.token, &to, 60);
    let second = f.transfer(&f.token, &to, 50);
    assert_eq!(
        f.check(vec![&f.env, first, second]),
        Err(Ok(Error::BudgetExceeded))
    );
    assert_eq!(f.client().budget(&f.token).unwrap().spent, 0);
}

#[test]
fn rejects_unapproved_contexts_and_signatures() {
    let f = Fixture::new();
    let to = f.mux(&f.merchant);
    let good = f.transfer(&f.token, &to, 1);
    for other in [
        f.mux(&f.other),
        MuxedAddress::from_string(&f.other.to_string()),
    ] {
        assert_eq!(
            f.check(vec![&f.env, f.transfer(&f.token, &other, 1)]),
            Err(Ok(Error::MerchantNotAllowed))
        );
    }
    assert_eq!(
        f.check(vec![&f.env, f.transfer(&f.other, &to, 1)]),
        Err(Ok(Error::NoBudget))
    );
    assert_eq!(f.check(vec![&f.env]), Err(Ok(Error::NotAllowed)));
    let mut wrong = match good.clone() {
        Context::Contract(call) => call,
        _ => unreachable!(),
    };
    wrong.fn_name = symbol_short!("approve");
    assert_eq!(
        f.check(vec![&f.env, Context::Contract(wrong)]),
        Err(Ok(Error::NotAllowed))
    );
    assert!(f
        .check_with(
            &SigningKey::from_bytes(&[4; 32]),
            vec![&f.env, good.clone()]
        )
        .is_err());
    assert!(f.client().try_set_paused(&true).is_err());
    assert!(f.client().try_set_budget(&f.token, &200, &60).is_err());
    f.client().mock_all_auths().set_paused(&true);
    assert_eq!(f.check(vec![&f.env, good]), Err(Ok(Error::Paused)));
}

#[test]
fn signed_sac_transfer_credits_base_vault() {
    use soroban_sdk::xdr::{
        Hash as XdrHash, HashIdPreimage, HashIdPreimageSorobanAuthorization, InvokeContractArgs,
        Limits, ScAddress, ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, WriteXdr,
    };
    let f = Fixture::new();
    let to = f.mux(&f.merchant);
    let amount = 25_i128;
    token::StellarAssetClient::new(&f.env, &f.token)
        .mock_all_auths()
        .mint(&f.wallet, &amount);
    let ScVal::Address(token_address) = (&f.token).into() else {
        panic!("expected token address");
    };
    let ScVal::Address(wallet_address @ ScAddress::Contract(_)) = (&f.wallet).into() else {
        panic!("expected wallet address");
    };
    let amount_val: soroban_sdk::Val = amount.into_val(&f.env);
    let invocation = SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: token_address,
            function_name: "transfer".try_into().unwrap(),
            args: [
                ScVal::from(&f.wallet),
                ScVal::from(&to),
                ScVal::try_from_val(&f.env, &amount_val).unwrap(),
            ]
            .to_vec()
            .try_into()
            .unwrap(),
        }),
        sub_invocations: Default::default(),
    };
    let nonce = 1;
    let expiry = f.env.ledger().sequence() + 10;
    let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
        network_id: XdrHash(f.env.ledger().network_id().to_array()),
        nonce,
        signature_expiration_ledger: expiry,
        invocation: invocation.clone(),
    });
    let bytes = soroban_sdk::Bytes::from_slice(&f.env, &preimage.to_xdr(Limits::none()).unwrap());
    let signature = f
        .key
        .sign(&f.env.crypto().sha256(&bytes).to_array())
        .to_bytes();
    f.env.set_auths(&[SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: wallet_address,
            nonce,
            signature_expiration_ledger: expiry,
            signature: ScVal::Bytes(signature.to_vec().try_into().unwrap()),
        }),
        root_invocation: invocation,
    }]);
    let token = token::TokenClient::new(&f.env, &f.token);
    token.transfer(&f.wallet, &to, &amount);
    assert_eq!(token.balance(&f.merchant), amount);
    assert_eq!(f.client().budget(&f.token).unwrap().spent, amount);
}
