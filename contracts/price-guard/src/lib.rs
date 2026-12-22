#![no_std]

use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, symbol_short, vec,
    Address, BytesN, Env, String, Symbol, Vec, I256, U256,
};

const USD_DECIMALS: u32 = 14;

#[contracttype]
pub struct FeedConfig {
    pub reflector: ReflectorFeed,
    pub redstone: RedstoneFeed,
    pub chainlink: ChainlinkFeed,
    pub min_sources: u32,
    pub max_spread_bps: u32,
}

#[contracttype]
pub enum ReflectorFeed {
    Disabled,
    Enabled(Address, Symbol, u64),
}

#[contracttype]
pub enum RedstoneFeed {
    Disabled,
    Enabled(Address, String, u64),
}

#[contracttype]
pub enum ChainlinkFeed {
    Disabled,
    Enabled(Address, BytesN<32>, u64),
}

#[contracttype]
#[derive(Debug, Eq, PartialEq)]
pub struct GuardedPrice {
    pub price: i128,
    pub sources: u32,
    pub spread_bps: u32,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Debug, Clone)]
pub struct Reading {
    pub source: Symbol,
    pub price: Option<i128>,
    pub age_secs: Option<u64>,
    pub used: bool,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum GuardError {
    NotEnoughSources = 1,
    SpreadTooWide = 2,
    UnknownAsset = 3,
    BadPrice = 4,
    InvalidConfig = 5,
}

#[contracttype]
enum Key {
    Admin,
    Feed(Symbol),
}

#[contracttype]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
pub struct ReflectorPrice {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
pub struct RedstonePrice {
    pub package_timestamp: u64,
    pub price: U256,
    pub write_timestamp: u64,
}

#[contracttype]
pub struct Round {
    pub answer: I256,
    pub round_id: u64,
    pub timestamp: u64,
}

#[contractclient(name = "ReflectorClient")]
pub trait Reflector {
    fn decimals() -> u32;
    fn lastprice(asset: Asset) -> Option<ReflectorPrice>;
}

// Soroban returns the successful value directly. try_ calls also catch oracle errors.
#[contractclient(name = "RedstoneClient")]
pub trait Redstone {
    fn read_price_data_for_feed(feed_id: String) -> RedstonePrice;
}

#[contractclient(name = "ChainlinkClient")]
pub trait Chainlink {
    fn latest_round(data_id: BytesN<32>, decimals: u32) -> Round;
}

#[contract]
pub struct PriceGuard;

#[contractimpl]
impl PriceGuard {
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&Key::Admin, &admin);
    }

    pub fn set_feed(env: Env, asset: Symbol, config: FeedConfig) -> Result<(), GuardError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&Key::Admin)
            .ok_or(GuardError::InvalidConfig)?;
        admin.require_auth();
        let addresses = [
            match &config.reflector {
                ReflectorFeed::Enabled(address, _, _) => Some(address),
                ReflectorFeed::Disabled => None,
            },
            match &config.redstone {
                RedstoneFeed::Enabled(address, _, _) => Some(address),
                RedstoneFeed::Disabled => None,
            },
            match &config.chainlink {
                ChainlinkFeed::Enabled(address, _, _) => Some(address),
                ChainlinkFeed::Disabled => None,
            },
        ];
        let count = addresses.iter().flatten().count() as u32;
        if config.min_sources == 0 || config.min_sources > count || config.max_spread_bps > 10_000 {
            return Err(GuardError::InvalidConfig);
        }
        for (i, address) in addresses.iter().enumerate() {
            if address.is_some() && addresses[..i].contains(address) {
                return Err(GuardError::InvalidConfig);
            }
        }
        env.storage().instance().set(&Key::Feed(asset), &config);
        Ok(())
    }

    pub fn feed(env: Env, asset: Symbol) -> Option<FeedConfig> {
        env.storage().instance().get(&Key::Feed(asset))
    }

    pub fn readings(env: Env, asset: Symbol) -> Result<Vec<Reading>, GuardError> {
        let config = Self::feed(env.clone(), asset).ok_or(GuardError::UnknownAsset)?;
        let mut readings = vec![&env];
        let now = env.ledger().timestamp();
        if let ReflectorFeed::Enabled(address, key, max_age) = config.reflector {
            let client = ReflectorClient::new(&env, &address);
            let sample = match (
                client.try_decimals(),
                client.try_lastprice(&Asset::Other(key)),
            ) {
                (Ok(Ok(decimals)), Ok(Ok(Some(data)))) => {
                    Some((normalize(data.price, decimals), data.timestamp))
                }
                _ => None,
            };
            readings.push_back(reading(symbol_short!("Reflector"), sample, now, max_age));
        }
        if let RedstoneFeed::Enabled(address, feed, max_age) = config.redstone {
            let client = RedstoneClient::new(&env, &address);
            let sample = client
                .try_read_price_data_for_feed(&feed)
                .ok()
                .and_then(Result::ok)
                .map(|data| {
                    let price = data
                        .price
                        .to_u128()
                        .and_then(|value| i128::try_from(value).ok());
                    (
                        price.and_then(|price| normalize(price, 8)),
                        data.package_timestamp / 1000,
                    )
                });
            readings.push_back(reading(symbol_short!("RedStone"), sample, now, max_age));
        }
        if let ChainlinkFeed::Enabled(address, id, max_age) = config.chainlink {
            let client = ChainlinkClient::new(&env, &address);
            let sample = client
                .try_latest_round(&id, &18)
                .ok()
                .and_then(Result::ok)
                .map(|data| {
                    (
                        data.answer.to_i128().and_then(|price| normalize(price, 18)),
                        data.timestamp,
                    )
                });
            readings.push_back(reading(symbol_short!("Chainlink"), sample, now, max_age));
        }
        Ok(readings)
    }

    pub fn price(env: Env, asset: Symbol) -> Result<GuardedPrice, GuardError> {
        let config = Self::feed(env.clone(), asset.clone()).ok_or(GuardError::UnknownAsset)?;
        let readings = Self::readings(env.clone(), asset)?;
        let now = env.ledger().timestamp();
        let mut oldest = now;
        let mut prices = [0; 3];
        let mut count = 0;
        for reading in readings.iter() {
            if let (true, Some(price), Some(age)) = (reading.used, reading.price, reading.age_secs)
            {
                prices[count] = price;
                count += 1;
                oldest = oldest.min(now - age);
            }
        }
        if count < config.min_sources as usize {
            return Err(GuardError::NotEnoughSources);
        }
        let prices = &mut prices[..count];
        prices.sort_unstable();
        let min = prices[0];
        let max = prices[count - 1];
        let median = if count == 2 {
            min + (max - min) / 2
        } else {
            prices[count / 2]
        };
        let numerator =
            U256::from_u128(&env, (max - min) as u128).mul(&U256::from_u32(&env, 10_000));
        let denominator = U256::from_u128(&env, median as u128);
        if numerator > denominator.mul(&U256::from_u32(&env, config.max_spread_bps)) {
            return Err(GuardError::SpreadTooWide);
        }
        let spread = numerator
            .div(&denominator)
            .to_u128()
            .ok_or(GuardError::BadPrice)?;
        Ok(GuardedPrice {
            price: median,
            sources: count as u32,
            spread_bps: spread as u32,
            timestamp: oldest,
        })
    }

    pub fn quote(
        env: Env,
        from: Symbol,
        to: Symbol,
        amount_in: i128,
        decimals_in: u32,
        decimals_out: u32,
    ) -> Result<i128, GuardError> {
        quote_amount(&env, from, to, amount_in, decimals_in, decimals_out, false)
    }

    pub fn quote_ceil(
        env: Env,
        from: Symbol,
        to: Symbol,
        amount_in: i128,
        decimals_in: u32,
        decimals_out: u32,
    ) -> Result<i128, GuardError> {
        quote_amount(&env, from, to, amount_in, decimals_in, decimals_out, true)
    }
}

fn quote_amount(
    env: &Env,
    from: Symbol,
    to: Symbol,
    amount_in: i128,
    decimals_in: u32,
    decimals_out: u32,
    round_up: bool,
) -> Result<i128, GuardError> {
    if amount_in <= 0 || decimals_in > 38 || decimals_out > 38 {
        return Err(GuardError::BadPrice);
    }
    let price = |asset: Symbol| -> Result<U256, GuardError> {
        let value = if asset == symbol_short!("USD") {
            10u128.pow(USD_DECIMALS)
        } else {
            PriceGuard::price(env.clone(), asset)?.price as u128
        };
        Ok(U256::from_u128(env, value))
    };
    let numerator = U256::from_u128(env, amount_in as u128).mul(&price(from)?);
    let mut denominator = price(to)?;
    let ten = U256::from_u32(env, 10);
    // Extend by decimal digits one at a time when scaling the numerator. Keep the remainder
    // so even a 38-decimal difference needs no intermediate wider than U256.
    let (mut quotient, remainder) = if decimals_out >= decimals_in {
        let mut quotient = numerator.div(&denominator);
        let mut remainder = numerator.rem_euclid(&denominator);
        for _ in decimals_in..decimals_out {
            if quotient
                .to_u128()
                .filter(|value| *value <= i128::MAX as u128)
                .is_none()
            {
                return Err(GuardError::BadPrice);
            }
            remainder = remainder.mul(&ten);
            quotient = quotient.mul(&ten).add(&remainder.div(&denominator));
            remainder = remainder.rem_euclid(&denominator);
        }
        (quotient, remainder)
    } else {
        denominator = denominator.mul(&ten.pow(decimals_in - decimals_out));
        (
            numerator.div(&denominator),
            numerator.rem_euclid(&denominator),
        )
    };
    if round_up && remainder != U256::from_u32(env, 0) {
        quotient = quotient.add(&U256::from_u32(env, 1));
    }
    quotient
        .to_u128()
        .and_then(|value| i128::try_from(value).ok())
        .ok_or(GuardError::BadPrice)
}

fn normalize(price: i128, decimals: u32) -> Option<i128> {
    if price <= 0 {
        return None;
    }
    let normalized = if decimals > USD_DECIMALS {
        price.checked_div(10i128.checked_pow(decimals - USD_DECIMALS)?)?
    } else {
        price.checked_mul(10i128.pow(USD_DECIMALS - decimals))?
    };
    (normalized > 0).then_some(normalized)
}

fn reading(source: Symbol, sample: Option<(Option<i128>, u64)>, now: u64, max_age: u64) -> Reading {
    let (price, age_secs) = sample.map_or((None, None), |(price, timestamp)| {
        (price, now.checked_sub(timestamp))
    });
    Reading {
        source,
        price,
        age_secs,
        used: price.is_some() && age_secs.is_some_and(|age| age <= max_age),
    }
}

#[cfg(test)]
mod test;
