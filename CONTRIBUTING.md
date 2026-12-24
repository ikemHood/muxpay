# Contributing

Issues and pull requests are welcome. For security problems, follow [SECURITY.md](SECURITY.md) instead.

## Setup

MuxPay uses npm workspaces. You need Node 22.12 or newer, Rust with the `wasm32v1-none` target, and Stellar CLI 30.0.1 or newer (set `STELLAR_CLI` if the one on your `PATH` is older).

```sh
rustup target add wasm32v1-none
cargo install --locked stellar-cli@30.0.1   # skip if you already have 30.0.1 or newer
npm run setup
```

The first setup takes about five minutes, mostly compiling contracts. It installs the locked dependencies, funds a testnet owner through Friendbot, builds all four contracts, and configures the price guard, default vault, refund swap and Soroswap demo pool. Deployment IDs and credentials are saved in the gitignored `.env`. Setup reuses deployed contracts when their WASM is unchanged and keeps existing pool liquidity.

## Run

- `npm run dev` starts the API on port 8787 and the web app on [localhost:5173](http://localhost:5173).
- `npm run demo` starts a temporary server and webhook receiver, runs the agent flow, pays and refunds a 1 XLM invoice, then pays a $0.50 invoice in XLM and waits for its automatic conversion. It also checks that the Circle USDC pool is refused. It takes about two minutes and prints the transaction hashes.
- `npm run demo:agent` runs only the agent flow. `npm run demo:crosschain` runs only the payment from Arc.
- To pay an invoice without a browser wallet, run `npx tsx scripts/pay.ts <invoiceId-or-W-address> <amount>`, for example `12.50`. For another token, set `PAYER_SECRET` to a funded testnet account and pass the token contract ID as the third argument. A bare invoice ID resolves against the default vault.
- To run the end-to-end check against a server that is already running, set `WEBHOOK_URL=http://127.0.0.1:8788/webhooks` and a shared `WEBHOOK_SECRET` for both, then run `npx tsx scripts/e2e.ts`. Set `BASE_URL` if the API is elsewhere.

## Where code goes

Each file covers one concern, and the entry points only connect them:

- **Contracts.** `lib.rs` is the public interface: short methods that call the functions behind them. `types.rs` holds storage keys, errors, events and data types, and `clients.rs` the other contracts it calls. The logic is in files named after what they do, such as `payouts.rs` and `sweep.rs` in the vault.
- **Server.** `api.ts` connects the routes in `routes/`. Queries live in `db/`, one file per subject, and are reached through `Store`, for example `store.refunds.pending()`. Table changes go in `db/schema.ts`.
- **Web.** `checkout/` and `dashboard/` have a file per screen or part of one.
- **MCP.** `merchant.ts` and `payer.ts` hold the tools for each role.

## Before you open a pull request

```sh
npm test            # SDK, API and contract tests
npm run typecheck   # TypeScript across workspaces and scripts
npm run build       # production web bundle
```

`npm run test:ts` and `npm run test:rust` run the two halves separately.

Keep changes small and in the style of the code around them. Add a test for anything that touches money. Never commit `.env` or any secret key. Say in the pull request what you tested and what you did not.
