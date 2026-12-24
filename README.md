<p align="center">
  <img src="docs/logo.svg" width="96" height="96" alt="MuxPay logo">
</p>

<h1 align="center">MuxPay</h1>

<p align="center">Accept crypto on your website and get paid in dollars. One line of code.</p>

<p align="center"><a href="https://muxpay.vercel.app"><b>Try it live on testnet</b></a></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/network-Stellar%20testnet-black" alt="Network: Stellar testnet">
  <img src="https://img.shields.io/badge/node-%3E%3D22.12-green" alt="Node 22.12 or newer">
</p>

MuxPay is for online shops that want to take crypto without holding it or building a checkout.

## What it does for merchants

- **Sell in dollars.** Name a product and a price. The customer sees what that is in each accepted token.
- **Add one tag to your site.** It renders a button that opens the checkout in an overlay. You build no checkout.
- **Take what the customer has.** XLM or USDC on Stellar, or USDC on Arc through Circle CCTP.
- **Limit price risk.** XLM paid against a dollar price is swapped to a dollar token automatically, if the swap price passes an on-chain oracle check.
- **Keep your own vault.** Each merchant has a separate vault contract owned by their Stellar wallet. [How the contracts work](docs/contracts.md)
- **Match every payment to its order.** Each invoice has its own deposit address and carries your order number. No memos.

## Add it to your site in a minute

Sign in to the dashboard with your Stellar wallet, create a product, and paste its snippet where you want the button:

```html
<script src="https://HOST/embed.js" data-product="prod_..." data-reference="order-1042"></script>
```

Replace `HOST` with your MuxPay server and `prod_...` with your product ID. `data-reference` is optional: it is your own order number, shown with the payment in the dashboard and the API. To know when to ship an order, check it on your server. The browser event is only for updating your page. See [Embed the checkout](docs/embed.md).

## How a payment flows

```mermaid
sequenceDiagram
    participant C as Customer
    participant M as Checkout modal
    participant S as MuxPay server
    participant V as Merchant vault
    participant P as Soroswap pool
    C->>M: Click "Pay with crypto"
    M->>S: Create a dollar invoice for the product
    S-->>M: Deposit address and locked token amounts
    alt XLM or USDC on Stellar
        C->>V: Transfer to the invoice address
    else USDC on Arc
        C->>S: Burn on Arc, then report the burn hash
        S->>V: Deliver Circle's attested transfer
    end
    S->>V: Watch transfer events and credit the invoice
    opt Paid in XLM
        S->>V: Ask the vault to convert
        V->>P: Swap, only at a price the oracles support
    end
    S-->>M: Paid
```

## Features

| Area | What you get |
| --- | --- |
| Checkout | Embeddable modal and hosted payment page, wallet payment, QR code and copyable address |
| Dashboard | Wallet sign-in, products, payments, balances, withdrawals, API keys, webhooks |
| Price protection | [Median of up to three oracles](docs/price-guard.md), slippage limit, refused swaps are retried |
| Cross-chain | [USDC from Arc](docs/cross-chain.md), delivered to the vault through Circle CCTP |
| API | [Invoices, products, refunds, treasury, signed webhooks](docs/api.md) |
| Agents | [x402 payments and MCP servers](docs/agents.md), with an on-chain spending budget |

## How to run

The quickest way is the live site, [muxpay.vercel.app](https://muxpay.vercel.app). Sign in with a Stellar wallet set to testnet, Varial or xBull. To run your own copy, follow the steps below.

You need Node 22.12 or newer, Rust with the `wasm32v1-none` target, and Stellar CLI 30.0.1 or newer. If `stellar` on your `PATH` is older, set `STELLAR_CLI` to the newer binary.

```sh
git clone https://github.com/ikemHood/muxpay.git
cd muxpay
rustup target add wasm32v1-none
cargo install --locked stellar-cli@30.0.1   # skip if you already have 30.0.1 or newer
npm run setup   # build and deploy to testnet, writes .env
npm run dev     # dashboard and API
```

Open [http://localhost:5173](http://localhost:5173) and sign in with a Stellar testnet wallet. Signing in is a free message signature. Then try your product's button in [Fern & Pine](examples/store), a one-page sample shop.

`npm run demo` runs the whole payment, refund, conversion and agent flow on testnet and prints the transaction hashes. Contract IDs and past transactions are in [Testnet contracts and transaction evidence](docs/deployments.md). See [Contributing](CONTRIBUTING.md) for setup details and tests.

## Project layout

| Path | Contents |
| --- | --- |
| [`contracts/vault`](contracts/vault) | Merchant vault: holds deposits, refunds, converts, withdraws |
| [`contracts/price-guard`](contracts/price-guard) | Median price across Reflector, RedStone and Chainlink |
| [`contracts/refund-swap`](contracts/refund-swap) | Refunds a converted sale in the token the customer paid with |
| [`contracts/agent-wallet`](contracts/agent-wallet) | Agent spending wallet with budgets and a merchant allowlist |
| [`apps/server`](apps/server) | API, payment watcher, conversions, cross-chain delivery, webhooks, x402 |
| [`apps/web`](apps/web) | Landing page, checkout and merchant dashboard |
| [`apps/mcp`](apps/mcp) | MCP server with merchant and payer roles |
| [`packages/sdk`](packages/sdk) | Address, event, webhook, CCTP and x402 helpers |
| [`examples/store`](examples/store) | Sample shop with the payment button |
| [`scripts`](scripts) | Deployment, demos and end-to-end check |

## Documentation

- [How the contracts work](docs/contracts.md)
- [Embed the checkout](docs/embed.md)
- [HTTP API, webhooks and configuration](docs/api.md)
- [Price guard and conversion](docs/price-guard.md)
- [Cross-chain payments](docs/cross-chain.md)
- [Agents, x402 and MCP](docs/agents.md)
- [Testnet contracts and transaction evidence](docs/deployments.md)
- [Host it on Vercel and Cloudflare](docs/hosting.md)
- [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md)

## Status and limits

MuxPay is a testnet project. Before you rely on it, know this:

- The contracts are unaudited.
- The dollar token that XLM converts into is **mUSDC**, a testnet stand-in with no redemption backing. It exists because the Circle USDC pool on testnet is mispriced. USDC payments stay as USDC.
- How large a sale converts depends on the depth of the testnet demo pool. A fresh `npm run setup` seeds it with 4,000 XLM, which only converts sales of about $2 until you run `npm run demo:pool`. That command deepens it to 250,000 XLM, enough for sales of up to about $100. A larger sale moves the pool price too far, so it waits as XLM.
- Nobody arbitrages the demo pool, so the live server trades it back to the oracle price every 5 minutes. Its conversion rates are kept up by MuxPay, not by a market.
- MuxPay's key both issues mUSDC and administers the price guard's oracles, so on this testnet deployment you trust MuxPay for both the dollar token and the price it is checked against. A vault's owner can switch to another guard.
- A conversion waits while the pool price is unfair. Until it goes through, you hold XLM and carry its price risk. You also carry it between the quote and the swap, and a swap may fill up to the slippage limit (1% by default) below the oracle price.
- A payment that arrives after its 30-minute checkout expires is not credited. The checkout and the dashboard both say so, and the merchant can refund it.
- Cross-chain payment has been tested from Arc only, and only through a script. It has not yet been tested with a browser wallet.
- A refund of a converted sale swaps the sale's dollars back at today's price, so the customer may get slightly more or less XLM than they paid. The vault must still hold the money. Payments from other chains have to be refunded by hand.
- MuxPay's operator key can convert your balance at a checked price. Only the wallet that owns a vault can withdraw or refund from it. You still rely on the server to match and report payments. See [Security](SECURITY.md).
- Merchants can sign in, withdraw and refund with Varial (formerly Freighter) or xBull. Customers can pay from checkout with Varial or Albedo. xBull cannot pay, because it does not yet read W addresses. Other wallets can copy the address or scan the QR code, if they support W addresses.

## License

[MIT](LICENSE)
