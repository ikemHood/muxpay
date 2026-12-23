# MuxPay

MuxPay gives merchants a separate Stellar testnet deposit address for each invoice. Each W address encodes the invoice ID and the same Soroban vault. The payer transfers a token to that address, and the watcher gets the invoice ID from the transfer event. Merchants can price invoices in USD and convert pooled vault balances to their settlement token.

![A merchant creates a $0.50 invoice, a payer pays it from checkout with a browser wallet, and the dashboard marks it paid](docs/wallet-demo.gif)

A $0.50 invoice paid on testnet from a browser wallet. The wallet approval popup is not shown.

**Who it is for**

- **Merchants and platforms** that take stablecoin payments and need each one matched to an order, without memos or an account per customer.
- **Developers building AI agents** that need to charge or pay over HTTP within a budget the owner controls.
- **Soroban developers** who want a reusable multi-oracle price check. PriceGuard works on its own.

**What is in the repo**

| Path | Contents |
| --- | --- |
| [`contracts/vault`](contracts/vault) | Holds invoice deposits, sends refunds, converts balances |
| [`contracts/price-guard`](contracts/price-guard) | Median price across Reflector, RedStone and Chainlink |
| [`contracts/agent-wallet`](contracts/agent-wallet) | Agent spending wallet with budgets and a merchant allowlist |
| [`apps/server`](apps/server) | Invoice API, payment watcher, webhooks, x402 settlement |
| [`apps/web`](apps/web) | Checkout page and merchant dashboard |
| [`apps/mcp`](apps/mcp) | MCP server with merchant and payer roles |
| [`packages/sdk`](packages/sdk) | W address, event, webhook and x402 client helpers |

Everything runs on Stellar testnet. The contracts are unaudited.

## How to run

Use Node 22.12 or newer, Rust with the `wasm32v1-none` target, and Stellar CLI **30.0.1 or newer**. If `stellar` on your PATH is older, set `STELLAR_CLI` to the full path of the newer binary.

```sh
rustup target add wasm32v1-none
cargo install --locked stellar-cli@30.0.1   # skip if `stellar --version` is already 30.0.1 or newer
npm run setup
npm run demo
```

The first setup takes about five minutes, mostly compiling the contracts. The demo takes about two. Setup installs the locked dependencies, funds a testnet owner through Friendbot, builds all three contracts, and configures the guard, vault, and Soroswap demo pool. It saves deployment IDs and credentials in the gitignored `.env` file. Setup reuses deployed contracts when their WASM is unchanged and preserves existing pool liquidity.

The demo starts a temporary server and webhook receiver. It pays and refunds a 1 XLM invoice, verifies the signed webhooks, then pays a $0.50 USD invoice in XLM. It compares the Circle USDC and mUSDC pools with the oracle price. Nobody arbitrages the mUSDC pool, so the demo first trades it back to the guard price if the market has moved, then submits the conversion and checks the result on chain. It prints transaction hashes and both pool decisions. The full demo also runs the agent flow below.

Run `npm run dev` to open [the dashboard](http://localhost:5173). Enter the `API_KEY` from `.env` to create an invoice or convert a balance from Treasury. Type amounts as you would write them, such as `0.50`. Checkout shows the exact token amounts and a W address the payer can copy or scan. For a payment without a browser wallet, run `npx tsx scripts/pay.ts <invoiceId-or-W-address> <amount>`, for example `12.50`. Set `PAYER_SECRET` to a funded testnet account and pass the token contract ID as the third argument to pay with another token.

## Price guard

[PriceGuard](contracts/price-guard) is a standalone Soroban contract that other apps can call without using MuxPay. An admin registers feeds per asset. `price` normalizes readings to 14 decimal places and drops failed, nonpositive, stale, and future-dated readings. It requires a configured minimum number of fresh sources and uses their median, or their mean when two readings survive. It rejects the result when the spread between the highest and lowest readings, divided by the median, exceeds the configured limit. The returned timestamp is the oldest reading used. `readings` exposes the samples and their eligibility. `quote` rounds down to output base units, and `quote_ceil` rounds up for checkout. Both support `USD` as a fixed-dollar quote unit.

| Source | Testnet contract | Max age |
| --- | --- | --- |
| Reflector SEP-40 | `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63` | 15 minutes |
| RedStone multi-feed adapter | `CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3` | 24 hours |
| Chainlink Data Feeds proxy | `CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4` | 24 hours |

XLM uses all three feeds and requires at least two. USDC uses Reflector and RedStone and requires both, so no single oracle ever decides a price. Reflector readings count as fresh for 15 minutes and RedStone readings for 24 hours, which covers RedStone's testnet heartbeat. If Reflector pauses for longer than that, USDC conversions stop until it recovers, by design. The spread limit is 150 basis points for both assets.

The vault derives its minimum Soroswap output from the guard quote minus the owner's slippage allowance, which defaults to 1%. It rejects quotes below the minimum and quotes more than 1% above fair value at the default setting. The owner or operator can execute only a route that ends at the configured settlement token. Soroban authorizes the router's nested input-token transfer to the first pair, and the vault receives the output.

The existing Circle USDC pool on testnet quotes several times the oracle value. The demo therefore uses **mUSDC**, a classic asset issued by the deployment account and wrapped as a Stellar Asset Contract. It uses the USDC oracle key as a testnet price reference. Setup seeded the XLM/mUSDC pool with 4,000 XLM and 476.5908396 mUSDC at the guard price. The vault received mUSDC without a classic trustline.

### Verified swap decisions

The paid USD invoice sent 4.205847 XLM to the vault. Both previews used that amount.

| Route | Fair output | Minimum output | Pool quote | Deviation | Decision |
| --- | ---: | ---: | ---: | ---: | --- |
| XLM → mUSDC | 0.5000777 | 0.4950769 | 0.4980447 | 0.40% | Approved and executed |
| XLM → Circle USDC | 0.5000777 | 0.4950769 | 2.4721100 | 394.34% | `PoolPriceDeviates` |

The Circle pool was simulated. The preview rejected the quote before the server signed a transaction.

## API and watcher

- `POST /api/invoices` accepts `amount`, `token`, `description`, and `expiresInSec`. Only `amount` is required for a token invoice. Amounts are integer strings in base units. XLM, Circle USDC, and mUSDC use seven decimal places. The default expiry is 24 hours.
- To create a $0.50 USD invoice, send `{"currency":"USD","amountUsd":"5000000"}`. The server stores one rounded-up quote per accepted token. The watcher credits any mix of quoted tokens at those rates for transfers that close before the invoice expires. It records late USD transfers in the payment history for reconciliation. The USD invoice's `amount` and `paidAmount` use seven decimal places, and each payment and webhook amount remains in the transferred token's base units.
- `GET /api/invoices` lists invoices. `GET /api/invoices/:id` includes payments and refunds. IDs are strings to preserve precision. `payUri` is the hosted checkout URL. USD invoices return the original `quotes` and the remaining `dueQuotes`.
- `POST /api/invoices/:id/refund` takes an optional `amount` and returns HTTP 202 with the pending refund hash for a token invoice. By default, it returns the unrefunded amount to the first payer who used the invoice token. For multiple payers, specify an amount within the first payer's remaining contribution. Refunds require `OPERATOR_SECRET` and enough of the original token in the vault. USD invoice refunds require manual reconciliation and an owner withdrawal.
- `GET /api/guard/:asset` returns oracle readings and the guarded price or rejection. `GET /api/balances` returns vault holdings and their guarded USD values when available.
- `POST /api/sweep` takes `token`, an optional `amount` in base units, and an optional `route`. The default route, `demo`, converts the requested amount or the full balance to mUSDC after checking the live pool quote. `soroswap-usdc` previews the Circle pool. A blocked response contains the available decision data and a reason, such as `PoolPriceDeviates`. An executed sweep returns its confirmed transaction hash.
- Send `Authorization: Bearer <API_KEY>` on POST requests. Reads and `GET /api/health` are public. The server binds to loopback by default.
- Set `WEBHOOK_URL` and `WEBHOOK_SECRET` to receive payment and refund events. Verify the raw body and `MuxPay-Signature` header with `verifyWebhook`. Signatures expire after five minutes. Deduplicate retries by payload `id`. Failed deliveries are retried up to eight total attempts.
- Token invoices record payments made in another token without crediting them, and still credit matching payments after expiry. The watcher saves its cursor in SQLite. A fresh database starts 100 ledgers back, or at `START_LEDGER` when set. Testnet RPC keeps about seven days of history. Use a fresh `DB_PATH` for a new vault.

See [`.env.example`](.env.example) for configuration. To run the E2E check against an existing server, set `WEBHOOK_URL=http://127.0.0.1:8788/webhooks` and a shared `WEBHOOK_SECRET` in both environments, then run `npx tsx scripts/e2e.ts`. Set `BASE_URL` if the API is at another origin.

## Agents

Run `npm run demo:agent` after deployment to exercise the merchant and payer MCP servers over stdio. The merchant creates a $0.50 invoice and the payer pays its locked XLM quote from the testnet agent wallet. The demo verifies the signed webhook, simulates two transfers that the wallet rejects, and pays a second invoice with the stock x402 client.

`GET /api/invoices/:id/x402` returns HTTP 402 with the amount still due and one C and W option per eligible token. The order puts C first because stock x402 Stellar clients still reject W addresses. The payer MCP prefers W. With W, the transfer event carries the invoice ID and the watcher can attribute the transfer on its own. A C transfer has no invoice ID. The server associates the confirmed transaction with the invoice and records the RPC event ID used by the watcher. A pending settlement returns HTTP 202 and the transaction hash while the server checks the chain.

MuxPay runs its own facilitator in the API process. The stock facilitator compares the transfer event with `payTo` directly, so it cannot confirm a W payment. The hosted x402.org facilitator also caps fees at 50,000 stroops. Most vault payments cost about 16,000 stroops, but one that pays storage rent exceeds that cap: the first payment into a new vault costs about 1.1 million. The local facilitator uses a separate fee payer and a configurable ceiling of 3,000,000 stroops (0.3 XLM) by default. It settles only transfers matching the invoice's current terms for this vault. Stock x402 clients paying in XLM also need an XLM entry in their spend controls because the stock default asset is USDC.

The unaudited agent wallet verifies the agent's Ed25519 signature, then allows only positive token transfers from the wallet to merchants approved by the owner. Approving a vault covers its W addresses. The owner can rotate the key, pause the wallet, withdraw, and configure per-token budgets. Deployment sets a 20 XLM budget per day. Spending counts against the current window even if the owner changes the limit. A fixed window can allow up to twice the limit across a window boundary.

Start each MCP role in a separate process. Replace the example paths with absolute paths to your checkout and inject the corresponding values from your local configuration. Only the payer process needs the agent signing key. Tool amounts use decimal strings in human units.

```json
{
  "mcpServers": {
    "muxpay-merchant": {
      "command": "node",
      "args": ["--import", "/absolute/path/to/muxpay/node_modules/tsx/dist/loader.mjs", "/absolute/path/to/muxpay/apps/mcp/src/main.ts"],
      "env": {
        "MUXPAY_ROLE": "merchant",
        "MUXPAY_URL": "http://127.0.0.1:8787",
        "MUXPAY_API_KEY": "<merchant API key>"
      }
    },
    "muxpay-payer": {
      "command": "node",
      "args": ["--import", "/absolute/path/to/muxpay/node_modules/tsx/dist/loader.mjs", "/absolute/path/to/muxpay/apps/mcp/src/main.ts"],
      "env": {
        "MUXPAY_ROLE": "payer",
        "AGENT_WALLET_ID": "<agent wallet contract ID>",
        "AGENT_SECRET": "<agent signing key>"
      }
    }
  }
}
```

| Testnet deployment | Address |
| --- | --- |
| Agent wallet | `CATLIAWMRYBWED75VY4I7PH5CXXE4YGA2Z4JGZYGLA5ERFCEG6WO4OQX` |
| Facilitator | `GB2QSAIKPOQFAGMCU2CI5KZEHJXGE3OWNFE3A52C7PSSI5YV4PF2DOFD` |

- [Agent wallet deployment](https://stellar.expert/explorer/testnet/tx/d85f18317ab04e3eaeddd5dd760485b72542829060b82e73f5fd834d59ae460a)
- [MCP agent wallet payment to W](https://stellar.expert/explorer/testnet/tx/aef0ffe13cb830f504401b46dec06b407628b2c46ffe41a05259a1f81474630a)
- [Stock x402 keypair payment to C](https://stellar.expert/explorer/testnet/tx/4e5eda133771259dcd64c21a0efd489e37c65e84097f8aa853336c874490da2b)

## Testnet deployment

| Contract | ID |
| --- | --- |
| Vault | `CCKYIDRB4ILLUK7QMP2GY2DHBTYW7KNYCWY6PHAABVJLQAYJS3UEZ26J` |
| PriceGuard | `CBY2IOXAMPG6EWQJ73CVIPMIC7DCCMKFXTRBVH5T4SJUSATRNLKLOZ6N` |
| Native XLM SAC | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| mUSDC SAC | `CBCDL7SRYT74MZLW7GAZDJWUXM73QTJHLDZXEGDC74RF42FOW35TF2S6` |
| Circle USDC SAC | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| Soroswap router | `CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD` |
| Soroswap factory | `CDP3HMUH6SMS3S7NPGNDJLULCOXXEPSHY4JKUKMBNQMATHDHWXRRJTBY` |
| XLM/mUSDC pair | `CDRR2YBTZGY3Q2MIO5ELUIMYCSKYU5KZSGVIPJVPG2T527GI7UEMLO7H` |
| XLM/Circle USDC pair | `CCBX3NZTCQLQFSPG7HBOKL4P2RVPOPVFHDNRTOSCCJWBTPL2GHEH7RQS` |

| Transaction | Stellar Expert |
| --- | --- |
| Vault deployment | [730429e2…83ff6a9](https://stellar.expert/explorer/testnet/tx/730429e2347dcd27574286210cdda3259f7f8e56af2306877235c966883ff6a9) |
| PriceGuard deployment | [bb74015f…faf7b3](https://stellar.expert/explorer/testnet/tx/bb74015f0e7efa9630e655ea37ac250145af3b96b7005b0be6253d9b93faf7b3) |
| mUSDC SAC creation | [d34c9da8…0cf878](https://stellar.expert/explorer/testnet/tx/d34c9da8bc59fef78a6ee359b9f39170c24a5a68802368f448e58f85080cf878) |
| Demo liquidity | [3572fcc5…b6025](https://stellar.expert/explorer/testnet/tx/3572fcc52e0312497ff350f50f757085f7fc30a4a3a23c94b15b300fbcdb6025) |
| W-address XLM payment | [4b0e6cb4…ca1138](https://stellar.expert/explorer/testnet/tx/4b0e6cb45d16c3a8e611ac68df6a34688d3fe78b794e8570021abaffa8ca1138) |
| XLM refund | [8d4532c1…b56c4a](https://stellar.expert/explorer/testnet/tx/8d4532c19681e9f84b54d8a167da8062c64c5f7ed57d9c3ad33d18416db56c4a) |
| USD invoice paid in XLM | [a2f66e3d…aa06ac](https://stellar.expert/explorer/testnet/tx/a2f66e3d309107541a1060d6caf3f58429d79a66b139de988ace7b0b5daa06ac) |
| $0.50 invoice paid from checkout with Varial | [6441cbf2…912101](https://stellar.expert/explorer/testnet/tx/6441cbf29101b6c6b06ed6d36d095945c0ef9d18510be8f339422d1115912101) |
| XLM converted to mUSDC | [de2e76f0…fcb2a2](https://stellar.expert/explorer/testnet/tx/de2e76f0620d5f8df7e9512adb43b5b8c37959863a17668d9db24ac51afcb2a2) |

## Scope

The demo uses a testnet asset with no redemption backing. Feed ages and market prices change over time. The demo pool drifts from the reference price between runs, so conversions from the dashboard may be blocked until `npm run demo` reprices it. Also, a large conversion can exceed the allowed deviation through its own price impact. Setup preserves the live reserves on rerun. Treasury has no per-invoice reserve for refunds. Paying a W address from checkout was tested with one browser wallet, Varial 5.55.0 (formerly Freighter). Other wallets are untested, so checkout also shows the address to copy or scan. Circle CCTP is out of scope because its forwarder cannot parse W destinations.

Run `npm test` for SDK, API, and contract tests. Run `npm run build` for the production web bundle and `npm run typecheck` for TypeScript across workspaces and scripts. To serve the production bundle, run `NODE_ENV=production npm run start -w @muxpay/server`.

## License

[MIT](LICENSE)
