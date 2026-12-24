//! Asks each enabled oracle for a price and puts the answers on the same scale.
//! An oracle that fails, or whose answer is too old, is reported but not used.

use crate::{
    clients::{Asset, ChainlinkClient, RedstoneClient, ReflectorClient},
    feeds,
    types::{ChainlinkFeed, GuardError, Reading, RedstoneFeed, ReflectorFeed},
};
use soroban_sdk::{symbol_short, vec, Env, Symbol, Vec};

/// Decimal places of every normalized dollar price.
pub const USD_DECIMALS: u32 = 14;

pub fn readings(env: &Env, asset: Symbol) -> Result<Vec<Reading>, GuardError> {
    let config = feeds::feed(env, asset).ok_or(GuardError::UnknownAsset)?;
    let mut readings = vec![env];
    let now = env.ledger().timestamp();
    if let ReflectorFeed::Enabled(address, key, max_age) = config.reflector {
        let client = ReflectorClient::new(env, &address);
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
        let client = RedstoneClient::new(env, &address);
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
        let client = ChainlinkClient::new(env, &address);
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
