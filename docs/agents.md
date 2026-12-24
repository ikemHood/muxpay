# Agents, x402 and MCP

[Back to the README](../README.md)

Run `npm run demo:agent` after deployment to exercise the merchant and payer MCP servers over stdio. The merchant creates a $0.50 invoice and the payer pays its locked XLM quote from the testnet agent wallet. The demo verifies the signed webhook, simulates two transfers that the wallet rejects, and pays a second invoice with the stock x402 client.

## x402

`GET /api/invoices/:id/x402` returns HTTP 402 with the amount still due and one C and W option per eligible token. The order puts C first because stock x402 Stellar clients still reject W addresses. The payer MCP prefers W. With W, the transfer event carries the invoice ID and the watcher can attribute the transfer on its own. A C transfer has no invoice ID. The server associates the confirmed transaction with the invoice and records the RPC event ID used by the watcher. A pending settlement returns HTTP 202 and the transaction hash while the server checks the chain.

MuxPay runs its own facilitator in the API process. The stock facilitator compares the transfer event with `payTo` directly, so it cannot confirm a W payment. The hosted x402.org facilitator also caps fees at 50,000 stroops. Most vault payments cost about 16,000 stroops, but one that pays storage rent exceeds that cap: the first payment into a new vault costs about 1.1 million. The local facilitator uses a separate fee payer and a configurable ceiling of 3,000,000 stroops (0.3 XLM) by default. It settles only transfers that match the invoice's current terms for its vault. Stock x402 clients paying in XLM also need an XLM entry in their spend controls because the stock default asset is USDC.

## Agent wallet

The unaudited [agent wallet](../contracts/agent-wallet) verifies the agent's Ed25519 signature, then allows only positive token transfers from the wallet to merchants approved by the owner. Approving a vault covers its W addresses. Each merchant vault needs its own approval. The owner can rotate the key, pause the wallet, withdraw, and configure per-token budgets. Deployment sets a 20 XLM budget per day. Spending counts against the current window even if the owner changes the limit. A fixed window can allow up to twice the limit across a window boundary.

## MCP servers

Start each role in a separate process. Replace the example paths with absolute paths to your checkout and take the values from your local configuration. Only the payer process needs the agent signing key. Tool amounts are decimal strings in human units.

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

## Testnet evidence

| Deployment | Address |
| --- | --- |
| Agent wallet | `CATLIAWMRYBWED75VY4I7PH5CXXE4YGA2Z4JGZYGLA5ERFCEG6WO4OQX` |
| Facilitator | `GB2QSAIKPOQFAGMCU2CI5KZEHJXGE3OWNFE3A52C7PSSI5YV4PF2DOFD` |

- [Agent wallet deployment](https://stellar.expert/explorer/testnet/tx/d85f18317ab04e3eaeddd5dd760485b72542829060b82e73f5fd834d59ae460a)
- [MCP agent wallet payment to W](https://stellar.expert/explorer/testnet/tx/aef0ffe13cb830f504401b46dec06b407628b2c46ffe41a05259a1f81474630a)
- [Stock x402 keypair payment to C](https://stellar.expert/explorer/testnet/tx/4e5eda133771259dcd64c21a0efd489e37c65e84097f8aa853336c874490da2b)
