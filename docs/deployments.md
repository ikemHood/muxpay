# Testnet contracts and transaction evidence

[Back to the README](../README.md)

Everything here is on Stellar testnet. The vault below is the default merchant's. Each merchant who signs up gets their own. These transactions were recorded with the deployment listed here; later contract changes need a new deployment.

## Live site

[muxpay.vercel.app](https://muxpay.vercel.app) has its own contracts:

| Contract | ID |
| --- | --- |
| Default vault | `CAHP24OWYGLTYPG2EWSABZOGCEMGJK4DYPW4PJJRTTNEJA7WI56Z6MT6` |
| PriceGuard | `CCZLP7URTGV6L6SB6Y7ELI7ZFCXD2S4I3ENTQEPG6636Y7CQFBHV2O2Q` |
| mUSDC SAC | `CBFXA5XOLFRJHMXRLL6PXMGBE4S3PSGGYCYTJ4OO7VM645SAX26M6S2A` |
| XLM/mUSDC pair | `CD27SSOPJKZCPGP7NOWAHIT3GSRHK2UGYUNHMEHJZYQIFYMS4H4BBXZD` |

A script ran a new merchant through the live site, on vault `CAVPUL56V6MJDRMUF4JY2BXMYLXHJL77EENEYL5RD5F35LWUPC2JZR3G`:

| Step | Stellar Expert |
| --- | --- |
| Customer pays in XLM | [e29dd148…12486404](https://stellar.expert/explorer/testnet/tx/e29dd148fa84674c148fabcdf75f107994adf186d887e727fff74cf112486404) |
| Automatic conversion to mUSDC | [95e218dc…543b9060](https://stellar.expert/explorer/testnet/tx/95e218dce38d8559248700e636d67255be7f4986c05756795f39fb62543b9060) |
| Merchant withdraws mUSDC | [61632561…24102eb3](https://stellar.expert/explorer/testnet/tx/616325619c74c68d8ac2b1d5c2c8457df5c02e1792f50b3ba524894524102eb3) |

The rest of this page covers the development deployment.

## Contracts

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

`npm run demo:merchant` signs in with a new account, waits for its vault, sells a $0.50 product and withdraws the proceeds. It also checks that MuxPay's own key cannot refund, withdraw or reconfigure the vault. Run on vault `CDBSVNTN2K572OFX2OWEILUIRJFWYW7Y2QDKBPVRQVGDMSUMHWWXWLCJ`, created in about 10 seconds:

| Step | Stellar Expert |
| --- | --- |
| Customer pays in XLM | [851ce418…e24f27](https://stellar.expert/explorer/testnet/tx/851ce418e83daa1a43dbca3759a58681835b2726d72a659fa8d0ba2fabe24f27) |
| Automatic conversion to mUSDC | [6ba900e3…be648e](https://stellar.expert/explorer/testnet/tx/6ba900e357ae00b45e618d43d0440aeae6b38102fc24edce6256714e35be648e) |
| Merchant withdraws mUSDC | [d5ad3fc7…5158da](https://stellar.expert/explorer/testnet/tx/d5ad3fc7084d491cc9d4b9f87b03807a5b2c94ffee9d7cfce7c16f6afa5158da) |

## Cross-chain payment

Arc burn `0x669b0f5a256ad25334bfaa8e836d37ffc7d8535bf06522891e9183bd75af6136` to Stellar delivery `dc77a2fb8514439fa52165ced321185176fa1788454e4ae5e92d9ef85153b1f1`, credited in 21 seconds. [Details](cross-chain.md#test-run).

## Browser wallet payment

![A merchant creates a $0.50 invoice, a payer pays it from checkout with a browser wallet, and the dashboard marks it paid](wallet-demo.gif)

A $0.50 invoice paid on testnet from Varial. This recording shows an earlier version of the interface. The wallet approval popup is not shown.
