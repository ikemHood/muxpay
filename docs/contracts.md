# How the contracts work

[Back to the README](../README.md)

Every merchant gets their own vault contract. Every order gets its own address on that vault, without deploying anything.

| Contract | How many | Holds money | What it does |
| --- | --- | --- | --- |
| [Vault](../contracts/vault) | One per merchant | Yes, that merchant's | Receives payments, converts, refunds, withdraws |
| [PriceGuard](../contracts/price-guard) | One, shared | No | Combines three oracles into one checked price |
| [RefundSwap](../contracts/refund-swap) | One, shared | Only within a transaction | Swaps a sale's dollars back and pays the customer |
| [Agent wallet](../contracts/agent-wallet) | One per agent | Yes, its owner's | Limits what an AI agent can spend and on whom. Merchants don't need one |

```mermaid
flowchart LR
    C[Customer] -->|pays the order's W address| V[Merchant's vault]
    V -->|asks for a fair price| G[PriceGuard]
    G --> O[Reflector, RedStone, Chainlink]
    V <-->|swaps XLM for dollars| P[Soroswap pool]
    V -->|withdrawal, signed by the owner| M[Merchant's wallet]
    V -->|refund, signed by the owner| R[RefundSwap]
    R <-->|swaps dollars for XLM| P
    R -->|pays back XLM| C
```

A payment that was not converted is refunded straight from the vault, without RefundSwap.

## How a merchant gets a vault

1. `npm run setup` uploads the vault code to Stellar once.
2. When a merchant names their shop, the server's relayer account creates a new contract from that code and pays the fee. This took 8 to 11 seconds in our test runs.
3. The constructor sets the merchant's wallet as the owner and MuxPay's key as the operator. The merchant signs nothing.

The server derives the address before it sends the transaction and checks the owner afterwards, so an interrupted deployment can be resumed without creating a second vault.

## How an order gets its address

A muxed contract address (`W…`) is the vault's address with a 64-bit number built in. MuxPay uses the invoice ID as that number. All the money lands in the one vault, and the transfer event says which invoice it was for. No memo and no extra contract is needed.

## Who can do what in a vault

| Action | Owner (merchant's wallet) | Operator (MuxPay's key) |
| --- | --- | --- |
| Withdraw | Yes | No |
| Refund | Yes | No |
| Convert to the settlement token, at a checked price | Yes | Yes |
| Change the operator, price guard, router, settlement token or slippage limit | Yes | No |

The vault has no upgrade function, so nobody can replace its code. That also means a new version of the vault reaches only vaults created after it.

MuxPay does control the PriceGuard's admin key, which chooses the oracles. An owner who does not want to rely on it can point their vault at another guard, or remove MuxPay as operator. The dashboard has no controls for this, so they would call the contract directly.

The server's built-in default vault is the exception: MuxPay's own key owns it. See [Security](../SECURITY.md).

## Why not one shared vault

A shared vault would mix every merchant's money and need its own ledger of who owns what. A bug or a stolen key could then affect everyone. With separate vaults, the token balance is the merchant's balance, and their wallet is the only key that can take it out. The cost is one deployment per merchant.

## Read more

- [Price guard and conversion](price-guard.md)
- [Agent wallet](agents.md#agent-wallet)
- [Contract IDs and transactions](deployments.md)
