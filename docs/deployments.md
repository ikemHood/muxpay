# Testnet contracts and transaction evidence

[Back to the README](../README.md)

Everything here is on Stellar testnet.

## Live site

[muxpay.vercel.app](https://muxpay.vercel.app) has its own contracts, deployed on December 24, 2026 from commit [`c0f76f0`](https://github.com/ikemHood/muxpay/tree/c0f76f0/contracts). The code on chain has the same hash as a build of that commit:

| Contract | ID | WASM hash |
| --- | --- | --- |
| Merchant vault, from the sale below | `CC5D27LC4ZJ3JQ7XPK2LTBBBJPF5AYGJNBDMLC34RH4QXQPEC33VB43U` | `cdc42beedfd44758ecab9891d87a2dadf8e525d9db969abb921f52cfbbf59c4b` |
| PriceGuard | `CBDRLXGW26X7SNV6WLXMRYZIERPWZUAWI6AEJHGG5FCOKI65PWZRDVI3` | `1fd61554a330fc3a65639cb42249fb3fffa609866cfef77d02efd8e1efb52c9e` |
| RefundSwap | `CDFNZN7E55YZY23YG53VYFYWIG6PHWZGCN4XVRRCQDPWSZSGNCWLFAMG` | `3094a06d21870dc2c5c7b051567ae0142cc4973c3eb7dd67b7c8c31e29c9a3e8` |
| Agent wallet | `CBEXR2XWRKPZOT25FBP5FZHTXF3RGPZSBQFJA6UANU5P6LU4TI2YPESQ` | `26be01ef7a619dddf10c6cbf8c5fd0eca4b66dde878eeda53f581e6c49cbd78c` |
| mUSDC SAC | `CBFXA5XOLFRJHMXRLL6PXMGBE4S3PSGGYCYTJ4OO7VM645SAX26M6S2A` | |
| XLM/mUSDC pair | `CD27SSOPJKZCPGP7NOWAHIT3GSRHK2UGYUNHMEHJZYQIFYMS4H4BBXZD` | |

Every new merchant's vault runs the vault code above. A vault cannot be upgraded, not even by MuxPay, so vaults created before that date keep the code from commit [`9d3fc4f`](https://github.com/ikemHood/muxpay/tree/9d3fc4f/contracts) or earlier. That includes the server's built-in vault, `CAHP24OWYGLTYPG2EWSABZOGCEMGJK4DYPW4PJJRTTNEJA7WI56Z6MT6`. The public functions are the same.

A script ran a new merchant through the live site. The vault was ready in 8 seconds. It sold a $0.50 product twice, withdrew one sale and refunded the other. The refunded customer had paid 4.279 XLM and got 4.2533644 XLM back:

| Step | Stellar Expert |
| --- | --- |
| Customer pays in XLM | [1b93a8b6…3c82a0fa](https://stellar.expert/explorer/testnet/tx/1b93a8b62a0576a0ba9c5db755560b199c35a60f58780b15e4195c433c82a0fa) |
| Automatic conversion to mUSDC | [4da5586a…6fc3ceca](https://stellar.expert/explorer/testnet/tx/4da5586a0f7a5461106deb084db01eb1c4c188b07d2711b5321aab406fc3ceca) |
| Merchant refunds the second sale in XLM | [e9b946ec…17c2475b](https://stellar.expert/explorer/testnet/tx/e9b946eca48c5b04c5aebdedc2a75039325cd2f558450a3161271f9817c2475b) |
| Merchant withdraws mUSDC | [03e752fb…b9742f8f](https://stellar.expert/explorer/testnet/tx/03e752fb7d0cc1b8c2be6eb9995f9113a017b80ad894766c058b1ea9b9742f8f) |

A $100 sale on another new vault, `CASGNFB4NRIJ53B6LNRLA5Z3ML4JKPIQY7CHT65JZ7PTHIOTBEBZ67OA`:

| Step | Stellar Expert |
| --- | --- |
| Customer pays 856.117 XLM | [5e025a2b…38c0ce72](https://stellar.expert/explorer/testnet/tx/5e025a2bcf0f64d4a2e02fe1f4d994b11b6477bcaa8cff7ea1e82fdb38c0ce72) |
| Automatic conversion to 99.3570567 mUSDC | [a37131ce…79782b92](https://stellar.expert/explorer/testnet/tx/a37131ceb58e55ca54d9b263d366ed1a5a3ab42c2de158a66cca29bf79782b92) |

The rest of this page covers the development deployment. It was recorded with earlier versions of the contracts, on the default merchant's vault.

## Contracts

| Contract | ID |
| --- | --- |
| Vault | `CCKYIDRB4ILLUK7QMP2GY2DHBTYW7KNYCWY6PHAABVJLQAYJS3UEZ26J` |
| PriceGuard | `CBY2IOXAMPG6EWQJ73CVIPMIC7DCCMKFXTRBVH5T4SJUSATRNLKLOZ6N` |
| RefundSwap | `CAVQ6CRZUZNZUMEWQJU3PDEYUBCDENSWLO5ZO6YI3GDJSCHFNFUUOEY7` |
| Native XLM SAC | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| mUSDC SAC | `CBCDL7SRYT74MZLW7GAZDJWUXM73QTJHLDZXEGDC74RF42FOW35TF2S6` |
| Circle USDC SAC | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| Soroswap router | `CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD` |
| Soroswap factory | `CDP3HMUH6SMS3S7NPGNDJLULCOXXEPSHY4JKUKMBNQMATHDHWXRRJTBY` |
| XLM/mUSDC pair | `CDRR2YBTZGY3Q2MIO5ELUIMYCSKYU5KZSGVIPJVPG2T527GI7UEMLO7H` |
| XLM/Circle USDC pair | `CCBX3NZTCQLQFSPG7HBOKL4P2RVPOPVFHDNRTOSCCJWBTPL2GHEH7RQS` |

Oracle contracts are listed in [Price guard](price-guard.md), CCTP contracts in [Cross-chain payments](cross-chain.md), and the agent wallet in [Agents](agents.md).

## Transactions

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

## Automatic conversion

| Step | Stellar Expert |
| --- | --- |
| XLM payment on a dollar invoice | [594a25b7…509ee9f](https://stellar.expert/explorer/testnet/tx/594a25b7740c7d20dc298cc545aeab1c6870d5a0fd297fb907d3b1e0b509ee9f) |
| Automatic conversion to mUSDC | [c1daa194…d9ad6ae6](https://stellar.expert/explorer/testnet/tx/c1daa194c9919e478092499777c2e0d2079eb3044522ee705b9cc21fd4ad9ae6) |

## New merchant, start to finish

`npm run demo:merchant` signs in with a new account, waits for its vault, sells a $0.50 product twice, refunds one sale and withdraws the other. It also checks that MuxPay's own key cannot refund, withdraw or reconfigure the vault. Run on vault `CDBSVNTN2K572OFX2OWEILUIRJFWYW7Y2QDKBPVRQVGDMSUMHWWXWLCJ`, created in about 10 seconds. The refund is from a later run:

| Step | Stellar Expert |
| --- | --- |
| Customer pays in XLM | [851ce418…e24f27](https://stellar.expert/explorer/testnet/tx/851ce418e83daa1a43dbca3759a58681835b2726d72a659fa8d0ba2fabe24f27) |
| Automatic conversion to mUSDC | [6ba900e3…be648e](https://stellar.expert/explorer/testnet/tx/6ba900e357ae00b45e618d43d0440aeae6b38102fc24edce6256714e35be648e) |
| Merchant refunds a converted sale in XLM | [df317260…071fad2c](https://stellar.expert/explorer/testnet/tx/df3172607ab0fba766c368ff91cdc6fb1df2d351fa7eb5e3c87b6424071fad2c) |
| Merchant withdraws mUSDC | [d5ad3fc7…5158da](https://stellar.expert/explorer/testnet/tx/d5ad3fc7084d491cc9d4b9f87b03807a5b2c94ffee9d7cfce7c16f6afa5158da) |

## Cross-chain payment

Arc burn `0x669b0f5a256ad25334bfaa8e836d37ffc7d8535bf06522891e9183bd75af6136` to Stellar delivery `dc77a2fb8514439fa52165ced321185176fa1788454e4ae5e92d9ef85153b1f1`, credited in 21 seconds. [Details](cross-chain.md#test-run).

## Browser wallet payment

![A merchant creates a $0.50 invoice, a payer pays it from checkout with a browser wallet, and the dashboard marks it paid](wallet-demo.gif)

A $0.50 invoice paid on testnet from Varial. This recording shows an earlier version of the interface. The wallet approval popup is not shown.
