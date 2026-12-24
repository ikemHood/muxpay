# HTTP API, webhooks and configuration

[Back to the README](../README.md)

Amounts are integer strings in base units. XLM, Circle USDC, mUSDC and dollar prices use seven decimal places, so `"140000000"` is $14.00. Errors are `{ "error": string }`. Invoice IDs are strings to preserve precision.

## Authentication

Send `Authorization: Bearer <api key>`, or use the httpOnly session cookie that the dashboard gets at sign-in. Cookie-authenticated writes also need a same-origin `Origin` header. The server's `API_KEY` environment value belongs to the built-in default merchant, which uses the `VAULT_ID` vault.

A merchant sees only their own invoices, products, balances, refunds and conversions.

| Route | Purpose |
| --- | --- |
| `GET /api/auth/challenge?address=G...` | Returns `{ nonce, message }`. Single use, expires in 5 minutes |
| `POST /api/auth/verify` | `{ nonce, signature }`, a base64 SEP-53 signature. Returns the merchant and sets a 7-day session cookie |
| `POST /api/auth/logout` | Ends the session |
| `GET /api/me` | The signed-in merchant, or 401 |
| `POST /api/me` | `{ name }`. The first call names the business and starts vault creation. Later calls rename |
| `POST /api/me/api-key` | Returns `{ apiKey }` once and replaces the previous key. Only its SHA-256 is stored |

A merchant has `id`, `address`, `name`, `vaultStatus` (`none`, `creating`, `ready` or `failed`), `vault`, `hasApiKey` and `createdAt`.

## Products and checkout

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /api/products` | Yes | List your products |
| `POST /api/products` | Yes | `{ name, description?, priceUsd }`. Returns 201 |
| `POST /api/products/:id/archive` | Yes | Stop selling a product |
| `GET /api/public/products/:id` | No | `{ id, name, description, priceUsd, merchantName }`. 404 if archived |
| `POST /api/public/products/:id/checkout` | No | `{ reference? }`. Rate limited. Returns 201 `{ invoiceId }`, a dollar invoice that expires in 30 minutes |

## Invoices

| Route | Auth | Purpose |
| --- | --- | --- |
| `POST /api/invoices` | Yes | Create an invoice |
| `GET /api/invoices` | Yes | List your invoices. `?reference=` finds the ones for one order |
| `GET /api/invoices/:id` | No | Invoice with payments, refunds, conversions and cross-chain transfers |
| `GET /api/invoices/:id/x402` | No | [x402 payment](agents.md#x402) |
| `POST /api/invoices/:id/crosschain` | No | [Report a burn on another chain](cross-chain.md#api) |
| `POST /api/invoices/:id/refund` | Yes | Refund the customer |

`POST /api/invoices` accepts `amount`, `token`, `description`, `reference` and `expiresInSec`. Only `amount` is required for a token invoice. The default expiry is 24 hours. `reference` is your own order number, up to 200 characters. On a product checkout it comes from the customer's browser, so compare the invoice's `amountUsd` and `productId` with your order before you ship.

For a dollar invoice, send `currency` and `amountUsd`:

```sh
curl https://HOST/api/invoices \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"currency":"USD","amountUsd":"5000000","reference":"order-1042"}'
```

The server stores one quote per accepted token. Quotes round up, to three decimals for amounts of 1 or more. The watcher credits any mix of quoted tokens at those rates for transfers that close before the invoice expires. Later transfers are not credited. They appear in `payments` with `late: true`, and the invoice's `latePayment` is `received` until they are refunded, then `refunded`. The invoice's `amount` and `paidAmount` are dollars. Each payment and webhook amount stays in the transferred token's base units. Dollar invoices return the original `quotes` and the remaining `dueQuotes`.

Invoice details also include `merchantName`, `vault`, `productId` for product checkouts, and `payUri`, the hosted checkout URL.

A refund takes an optional `amount` and returns 202 with the pending transaction hash. By default it returns the unrefunded amount to the first payer who used the invoice token. With several payers, give an amount within the first payer's remaining contribution. The vault must hold enough of the token. The server signs refunds for the default merchant with `OPERATOR_SECRET`. For any other merchant the response includes `unsignedXdr`, which the vault's owner must sign and submit within five minutes.

Dollar invoices, which include product checkouts, are refunded one whole payment at a time, without an `amount`. With several payments, pass the `eventId` of the one to return. The invoice's `paymentRefunds` lists each payment with either `spend`, what the refund takes from the vault, or `unavailable`, the reason it cannot be refunded:

- A payment that was not converted goes back as it came.
- A converted payment goes through the [refund swap](price-guard.md#refunds-of-converted-sales). The vault's owner still signs a single transaction. The refund's `payoutToken` and `payoutAmount` show what the customer received.
- A payment from another chain, or one converted by hand, has to be refunded from the owner's wallet.

`refundedAmount` counts the dollars the payment was credited for. The refund returns 409 when the vault no longer holds enough, or when the pool price is too far from the market.

## Treasury

| Route | Purpose |
| --- | --- |
| `GET /api/balances` | Vault holdings and their guarded dollar values when available |
| `GET /api/guard/:asset` | Oracle readings and the guarded price or rejection |
| `POST /api/sweep` | `{ token, amount?, route? }`. Convert a balance |
| `POST /api/sweep/preview` | The same check without sending a transaction |

The default route, `demo`, converts the amount (or the full balance) to mUSDC after checking the live pool quote. `soroswap-usdc` previews the Circle USDC pool and never executes. A blocked response carries the decision data and a reason such as `PoolPriceDeviates`. An executed sweep returns its confirmed transaction hash. See [Price guard and conversion](price-guard.md).

## Webhooks

MuxPay sends `invoice.paid`, `invoice.partially_paid`, `invoice.overpaid` and `invoice.refunded` events. Each merchant receives only the events of their own invoices.

Set your webhook on the dashboard's Developers page, or through the API with your session or API key:

| Request | Effect |
| --- | --- |
| `GET /api/me/webhook` | `{ "url": "https://..." }`, or `null` when none is set |
| `POST /api/me/webhook` with `{ "url": "https://..." }` | Sets the address. The first time, the response also has the signing `secret` |
| `POST /api/me/webhook/secret` | Issues a new `secret`. The old one stops being used at once |
| `DELETE /api/me/webhook` | Removes the webhook and drops undelivered events. Returns 204 |

The secret is returned only when it is issued, so store it then. If you lose it, issue a new one. Events that are still waiting when you change the address go to the new one.

The address must use `https`, carry no user name or password, and resolve only to public addresses. Loopback, private, link-local and other reserved addresses are refused, both when you save it and before each delivery. Redirects are not followed.

The default merchant, who signs in with the server's operator account or uses `API_KEY`, is configured by `WEBHOOK_URL` and `WEBHOOK_SECRET` instead. These belong to whoever runs the server, are not restricted to public `https` addresses, and cannot be changed through the API.

Verify the raw body and the `MuxPay-Signature` header with `verifyWebhook` from [`@muxpay/sdk`](../packages/sdk/src/index.ts). Signatures expire after five minutes. Deduplicate retries by the payload `id`. A delivery succeeds on any 2xx response within five seconds. A failed one is retried, up to eight attempts in total.

## Watcher

The watcher reads token transfer events and takes the invoice ID from the deposit address. A payment counts only if it arrived in that invoice's vault. Token invoices record a payment made in another token without crediting it, and still credit matching payments after expiry. The watcher saves its cursor in SQLite. A fresh database starts 100 ledgers back, or at `START_LEDGER`. Testnet RPC keeps about seven days of history. If the watcher was stopped for longer than that, it restarts from the oldest ledger RPC still has and logs the range it could not read. Payments made in that range are not credited. Use a fresh `DB_PATH` for a new default vault.

## Configuration

`npm run setup` writes the required values to `.env`. [`.env.example`](../.env.example) lists them.

| Variable | Purpose |
| --- | --- |
| `VAULT_ID`, `API_KEY` | Vault and key of the default merchant |
| `VAULT_WASM_HASH` | Contract code used to create merchant vaults |
| `PRICE_GUARD_ID`, `SETTLEMENT_TOKEN` | Price guard and the token conversions produce. Set both or neither |
| `REFUND_SWAP_ID` | Refund swap contract. Without it, converted payments cannot be refunded through the API |
| `ACCEPTED_TOKENS`, `TOKEN_GUARD_KEYS` | Accepted token contracts and their oracle keys |
| `OPERATOR_SECRET` | Signs conversions, and refunds for the default merchant |
| `RELAYER_SECRET` | Creates merchant vaults and delivers cross-chain transfers. Must differ from the operator |
| `FACILITATOR_SECRET`, `FACILITATOR_MAX_FEE_STROOPS` | x402 settlement fee payer and fee ceiling |
| `AUTO_CONVERT` | Set to `false` to turn off automatic conversion |
| `WEBHOOK_URL`, `WEBHOOK_SECRET` | The default merchant's webhook |
| `HOST`, `PORT`, `DB_PATH`, `RPC_URL`, `START_LEDGER` | Server settings. The server binds to loopback by default |
| `TRUST_PROXY` | Set to `true` only behind a proxy you control, so rate limits read `X-Forwarded-For` |
| `CLIENT_IP_HEADER` | Header to read instead of `X-Forwarded-For` when `TRUST_PROXY` is on |
| `PUBLIC_URL` | The address visitors use. Set it when a proxy in front replaces the `Host` header |
| `DEMO_POOL_UPKEEP` | Set to `true` to trade the testnet demo pool back to the oracle price every five minutes |

To serve the production build:

```sh
npm run build
NODE_ENV=production npm run start -w @muxpay/server
```
