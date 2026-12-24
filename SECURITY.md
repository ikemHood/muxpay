# Security

MuxPay runs on Stellar testnet only. The contracts and server have not been audited. Do not use them with real funds.

## Report a vulnerability

Please report privately: open the repository's **Security** tab on GitHub and choose **Report a vulnerability**. If that option is not available, open an issue asking for a private channel, without any details of the problem.

Include what is affected, how to reproduce it and what an attacker could gain.

## Trust model

- Each merchant has a vault contract owned by their Stellar wallet. Only the owner can call `withdraw` or `refund`, or change the vault's configuration.
- MuxPay's operator key can only convert balances. A conversion must end in the settlement token and pass the price check. The token stays in the vault.
- MuxPay's key is also the admin of the shared PriceGuard, so it chooses the oracles that conversions are checked against. A vault's owner can switch to another guard.
- `refund` does not limit the recipient or the amount, so check what your wallet shows before you sign one.
- Refunding a converted sale calls the RefundSwap contract, which takes the money from the vault and pays the customer in the same transaction. It has no admin and cannot take anything from a vault without the owner's signature.
- The built-in default merchant is different: the server's own key owns that vault and can move its funds. It is meant for whoever runs the server.
- The relayer key creates vaults and delivers cross-chain transfers. The facilitator key pays x402 fees. Keep all keys separate and out of version control.
- The browser `muxpay:paid` event can be faked. Fulfil orders only after checking the API from your server.
- Invoice details are public to anyone with the invoice ID, which is random. They include the description and the payments.
- The agent wallet limits what an agent can spend. A fixed budget window can allow up to twice the limit across a window boundary.
