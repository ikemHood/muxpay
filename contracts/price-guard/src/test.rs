use super::*;
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger},
    BytesN, String, I256, U256,
};

#[contract]
struct MockReflector;

#[contractimpl]
impl MockReflector {
    pub fn decimals() -> u32 {
        14
    }

    pub fn lastprice(env: Env, _asset: Asset) -> Option<ReflectorPrice> {
        Some(ReflectorPrice {
            price: 100_000_000_000_000,
            timestamp: env.ledger().timestamp() - 3,
        })
    }
}

#[contract]
struct MockRedstone;

#[contractimpl]
impl MockRedstone {
    pub fn read_price_data_for_feed(
        env: Env,
        feed_id: String,
    ) -> Result<RedstonePrice, GuardError> {
        if feed_id == String::from_str(&env, "fail") {
            return Err(GuardError::BadPrice);
        }
        Ok(RedstonePrice {
            package_timestamp: (env.ledger().timestamp() - 60) * 1000,
            write_timestamp: env.ledger().timestamp() * 1000,
            price: U256::from_u128(&env, 101_000_000),
        })
    }
}

#[contract]
struct MockChainlink;

#[contractimpl]
impl MockChainlink {
    pub fn latest_round(env: Env, _data_id: BytesN<32>, decimals: u32) -> Round {
        assert_eq!(decimals, 18);
        Round {
            answer: I256::from_i128(&env, 1_020_000_000_000_000_000),
            round_id: 42,
            timestamp: env.ledger().timestamp() - 2,
        }
    }
}

struct Fixture {
    env: Env,
    guard: Address,
    reflector: Address,
    redstone: Address,
    chainlink: Address,
}

impl Fixture {
    fn new() -> Self {
        let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.mock_all_auths();
        env.ledger().with_mut(|ledger| ledger.timestamp = 1_000);
        Self {
            guard: env.register(PriceGuard, (Address::generate(&env),)),
            reflector: env.register(MockReflector, ()),
            redstone: env.register(MockRedstone, ()),
            chainlink: env.register(MockChainlink, ()),
            env,
        }
    }

    fn client(&self) -> PriceGuardClient<'_> {
        PriceGuardClient::new(&self.env, &self.guard)
    }

    fn configure(&self, red_age: u64, red_feed: &str, min_sources: u32, max_spread_bps: u32) {
        self.client().set_feed(
            &symbol_short!("XLM"),
            &FeedConfig {
                reflector: ReflectorFeed::Enabled(self.reflector.clone(), symbol_short!("XLM"), 20),
                redstone: RedstoneFeed::Enabled(
                    self.redstone.clone(),
                    String::from_str(&self.env, red_feed),
                    red_age,
                ),
                chainlink: ChainlinkFeed::Enabled(
                    self.chainlink.clone(),
                    BytesN::from_array(&self.env, &[0; 32]),
                    20,
                ),
                min_sources,
                max_spread_bps,
            },
        );
    }
}

#[test]
fn normalizes_three_sources_and_returns_the_median() {
    let f = Fixture::new();
    f.configure(100, "XLM", 2, 200);
    let client = f.client();
    let key = symbol_short!("XLM");
    let readings = client.readings(&key);
    assert_eq!(readings.get(0).unwrap().price, Some(100_000_000_000_000));
    assert_eq!(readings.get(1).unwrap().price, Some(101_000_000_000_000));
    assert_eq!(readings.get(2).unwrap().price, Some(102_000_000_000_000));
    assert_eq!(
        client.price(&key),
        GuardedPrice {
            price: 101_000_000_000_000,
            sources: 3,
            spread_bps: 198,
            timestamp: 940,
        }
    );
    assert_eq!(
        client.quote(&key, &symbol_short!("USD"), &100, &2, &4),
        10_100
    );
    assert_eq!(client.quote(&symbol_short!("USD"), &key, &100, &2, &2), 99);
    assert_eq!(
        client.quote_ceil(&symbol_short!("USD"), &key, &100, &2, &2),
        100
    );
}

#[test]
fn drops_stale_reading_and_averages_remaining_prices() {
    let f = Fixture::new();
    f.configure(20, "XLM", 2, 200);
    let client = f.client();
    let key = symbol_short!("XLM");
    let stale = client.readings(&key).get(1).unwrap();
    assert_eq!(stale.age_secs, Some(60));
    assert!(!stale.used);
    assert_eq!(client.price(&key).price, 101_000_000_000_000);
    assert_eq!(client.price(&key).sources, 2);
    assert_eq!(client.price(&key).timestamp, 997);
}

#[test]
fn rejects_insufficient_sources_and_excessive_spread() {
    let f = Fixture::new();
    let key = symbol_short!("XLM");
    f.configure(20, "XLM", 3, 200);
    assert_eq!(
        f.client().try_price(&key),
        Err(Ok(GuardError::NotEnoughSources))
    );
    f.configure(100, "XLM", 2, 150);
    assert_eq!(
        f.client().try_price(&key),
        Err(Ok(GuardError::SpreadTooWide))
    );
    assert_eq!(
        f.client().try_price(&symbol_short!("missing")),
        Err(Ok(GuardError::UnknownAsset))
    );
}

#[test]
fn ignores_oracle_contract_error() {
    let f = Fixture::new();
    f.configure(100, "fail", 2, 200);
    let client = f.client();
    let key = symbol_short!("XLM");
    let failed = client.readings(&key).get(1).unwrap();
    assert_eq!(failed.price, None);
    assert!(!failed.used);
    assert_eq!(client.price(&key).sources, 2);
}
