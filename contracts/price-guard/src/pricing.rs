//! Turns oracle readings into one price, and prices into quotes.

use crate::{
    feeds,
    oracles::{self, USD_DECIMALS},
    types::{GuardError, GuardedPrice},
};
use soroban_sdk::{symbol_short, Env, Symbol, U256};

/// The median of the usable readings, refused when there are too few or they disagree.
pub fn price(env: &Env, asset: Symbol) -> Result<GuardedPrice, GuardError> {
    let config = feeds::feed(env, asset.clone()).ok_or(GuardError::UnknownAsset)?;
    let readings = oracles::readings(env, asset)?;
    let now = env.ledger().timestamp();
    let mut oldest = now;
    let mut prices = [0; 3];
    let mut count = 0;
    for reading in readings.iter() {
        if let (true, Some(price), Some(age)) = (reading.used, reading.price, reading.age_secs) {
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
    let numerator = U256::from_u128(env, (max - min) as u128).mul(&U256::from_u32(env, 10_000));
    let denominator = U256::from_u128(env, median as u128);
    if numerator > denominator.mul(&U256::from_u32(env, config.max_spread_bps)) {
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

/// Converts an amount from one asset to another at guarded prices.
pub fn quote(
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
    let usd_price = |asset: Symbol| -> Result<U256, GuardError> {
        let value = if asset == symbol_short!("USD") {
            10u128.pow(USD_DECIMALS)
        } else {
            price(env, asset)?.price as u128
        };
        Ok(U256::from_u128(env, value))
    };
    let numerator = U256::from_u128(env, amount_in as u128).mul(&usd_price(from)?);
    let mut denominator = usd_price(to)?;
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
