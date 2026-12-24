# Cross-chain payments

[Back to the README](../README.md)

A customer can pay a dollar invoice with USDC on Arc testnet. Circle CCTP v2 moves it to Stellar, and it lands in the merchant's vault. Arc is the only source chain today.

## Flow

1. The payer approves the exact USDC amount on Arc and calls `depositForBurnWithHook`.
2. The checkout reports the burn hash to the server. It keeps the hash in the browser, so a reload reports it again and does not pay twice.
3. The server fetches Circle's attestation and checks that the message pays this invoice and this vault.
4. The relayer calls `mint_and_forward` on Circle's Stellar forwarder. Anyone may make this call, and Circle accepts each message once.
5. The watcher takes the invoice ID from the attested message and credits the invoice.

Circle's forwarder cannot parse the muxed invoice address, so the transfer goes to the vault's C address. The invoice ID travels in the hook bytes that Circle reserves for integrators. Both `mintRecipient` and `destinationCaller` must be the forwarder, or the burned USDC cannot be recovered.

CCTP uses six decimals and Stellar USDC uses seven, so the amount is rounded up. That remainder of at most 10 Stellar base units is not treated as an overpayment. USDC is already a dollar token, so nothing is converted.

The checkout refuses to start a cross-chain payment when the invoice expires in under five minutes. A transfer credited after expiry does not mark a dollar invoice paid. The checkout and the dashboard show it as late.

## API

`POST /api/invoices/:id/crosschain` with `{ "sourceDomain": 26, "burnTxHash": "0x..." }` needs no authentication, because payers report their own transfers. The server looks the transaction up on Arc first, so a made-up hash gets a 404 and takes no slot. It returns 202 for a real one. The invoice detail shows each transfer as `attesting`, `delivering`, `delivered` or `failed`. The server stops waiting after 30 minutes if Circle has no record of the burn, and reporting it again restarts the check. At most 100 transfers can be in progress at once.

The server needs `RELAYER_SECRET`. `npm run setup` creates it.

## Constants

| Name | Value |
| --- | --- |
| Arc CCTP domain | `26` |
| Stellar CCTP domain | `27` |
| CCTP forwarder (Stellar) | `CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ` |
| CCTP message transmitter (Stellar) | `CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY` |
| USDC (Arc) | `0x3600000000000000000000000000000000000000` |
| TokenMessenger (Arc) | `0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA` |

## Test run

A dollar invoice was paid from Arc and credited in 21 seconds.

| Step | Transaction |
| --- | --- |
| Burn on Arc | [`0x669b0f5a256ad25334bfaa8e836d37ffc7d8535bf06522891e9183bd75af6136`](https://explorer.testnet.arc.io/tx/0x669b0f5a256ad25334bfaa8e836d37ffc7d8535bf06522891e9183bd75af6136) |
| Delivery on Stellar | [`dc77a2fb8514439fa52165ced321185176fa1788454e4ae5e92d9ef85153b1f1`](https://stellar.expert/explorer/testnet/tx/dc77a2fb8514439fa52165ced321185176fa1788454e4ae5e92d9ef85153b1f1) |

This ran through [`scripts/crosschain.ts`](../scripts/crosschain.ts), not a browser wallet. To repeat it, run `npm run demo:crosschain` after setup. The script creates throwaway testnet keys, buys testnet USDC with Friendbot XLM and has Circle deliver it to Arc first.
