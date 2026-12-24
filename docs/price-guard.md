# Price guard and conversion

[Back to the README](../README.md)

## Automatic conversion

When a payment in XLM (or another volatile accepted token) is credited to a dollar invoice, the server queues a conversion of that amount into the settlement token. USDC payments are left as they are. Token invoices are not converted.

The vault checks the price on chain before every swap. If it refuses, the conversion stays pending and is retried after 30 seconds, then at doubling intervals up to 10 minutes. The merchant holds XLM until a retry succeeds. Set `AUTO_CONVERT=false` to turn this off.

## Price guard

[PriceGuard](../contracts/price-guard) is a standalone Soroban contract that other apps can call without using MuxPay. An admin registers feeds per asset. `price` normalizes readings to 14 decimal places and drops failed, nonpositive, stale and future-dated readings. It requires a configured minimum number of fresh sources and uses their median, or their mean when two readings survive. It rejects the result when the spread between the highest and lowest readings, divided by the median, exceeds the configured limit. The returned timestamp is the oldest reading used. `readings` exposes the samples and their eligibility. `quote` rounds down to output base units, and `quote_ceil` rounds up for checkout. Both support `USD` as a fixed-dollar quote unit.

| Source | Testnet contract | Max age |
| --- | --- | --- |
| Reflector SEP-40 | `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63` | 15 minutes |
| RedStone multi-feed adapter | `CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3` | 24 hours |
| Chainlink Data Feeds proxy | `CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4` | 24 hours |

XLM uses all three feeds and requires at least two. USDC uses Reflector and RedStone and requires both, so no single oracle ever decides a price. Reflector readings count as fresh for 15 minutes and RedStone readings for 24 hours, which covers RedStone's testnet heartbeat. If Reflector pauses for longer than that, USDC conversions stop until it recovers, by design. The spread limit is 150 basis points for both assets.

## Swap check

The vault derives its minimum Soroswap output from the guard quote minus the owner's slippage allowance, which defaults to 1%. It rejects quotes below the minimum, and quotes more than 1% above fair value at the default setting. The owner or operator can execute only a route that ends at the configured settlement token. Soroban authorizes the router's nested input-token transfer to the first pair, and the vault receives the output.

## Refunds of converted sales

A customer who paid XLM may not be able to receive mUSDC, so [RefundSwap](../contracts/refund-swap) sends XLM back. In one transaction, signed by the vault's owner, it checks the pool against the vault's price guard, takes what the sale was converted to from the vault, swaps it and pays the customer. If any step fails, nothing moves. The contract has no admin and keeps no balance. It works with every existing vault, because it calls the vault's own `refund`.

The merchant spends exactly what the sale brought in. The customer gets what that buys now, so the price change since the sale and the pool's fee on both swaps are theirs.

## Why mUSDC

The existing Circle USDC pool on testnet quotes several times the oracle value. MuxPay therefore converts to **mUSDC**, a classic asset issued by the deployment account and wrapped as a Stellar Asset Contract. It uses the USDC oracle key as a testnet price reference and has no redemption backing. Setup seeded the XLM/mUSDC pool with 4,000 XLM and 476.5908396 mUSDC at the guard price. The vault receives mUSDC without a classic trustline.

Nobody arbitrages this pool, so it drifts from the reference price and conversions may be blocked until `npm run demo:pool` reprices it. That command also deepens the pool to 250,000 XLM, enough for a $100 sale to convert. It collects the XLM from about 25 Friendbot accounts, which takes a few minutes. A large conversion can also exceed the allowed deviation through its own price impact. Setup preserves the live reserves on rerun. The treasury keeps no per-invoice reserve for refunds, so a refund needs the money to still be in the vault.

## Verified swap decisions

A paid $0.50 invoice sent 4.205847 XLM to the vault. Both previews used that amount.

| Route | Fair output | Minimum output | Pool quote | Deviation | Decision |
| --- | ---: | ---: | ---: | ---: | --- |
| XLM to mUSDC | 0.5000777 | 0.4950769 | 0.4980447 | 0.40% | Approved and executed |
| XLM to Circle USDC | 0.5000777 | 0.4950769 | 2.4721100 | 394.34% | `PoolPriceDeviates` |

The Circle pool was simulated. The preview rejected the quote before the server signed a transaction. Transactions are listed in [Testnet contracts and evidence](deployments.md).
