import { Account, Address, Contract, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, scValToNative } from "@stellar/stellar-sdk";
import { SOROSWAP } from "@muxpay/sdk/network";
import { scAddress, scAmount, simulate, submit, XLM } from "@muxpay/sdk/stellar";
import { loadEnv } from "./env";
import { repriceDemoPool } from "./pool";
import { fund, signedOperation, testnet } from "./testnet";

// Stop payments to this server's vaults first: conversions use the same operator account.
loadEnv();
const { OPERATOR_SECRET, DEMO_PAIR_ID, SETTLEMENT_TOKEN, PRICE_GUARD_ID } = process.env;
if (!OPERATOR_SECRET || !DEMO_PAIR_ID || !SETTLEMENT_TOKEN || !PRICE_GUARD_ID) throw new Error("Run npm run setup first");
const server = testnet();
const owner = Keypair.fromSecret(OPERATOR_SECRET);
await repriceDemoPool(server, owner, { pair: DEMO_PAIR_ID, settlement: SETTLEMENT_TOKEN, guard: PRICE_GUARD_ID });

// A $100 sale is about 860 XLM. In a shallow pool that moves the price enough for the guard to refuse it.
const DEPTH = 250_000n * 10_000_000n;
const pair = new Contract(DEMO_PAIR_ID);
const read = async (fn: string) => scValToNative(await simulate(server, pair.call(fn)));
const reserves = await read("get_reserves") as [bigint, bigint];
const [xlm, stable] = await read("token_0") === XLM ? reserves : [reserves[1], reserves[0]];
if (xlm < DEPTH) {
  const add = DEPTH - xlm;
  const spare = 1_000n * 10_000_000n;
  const held = scValToNative(await simulate(server, new Contract(XLM).call("balance", scAddress(owner.publicKey())))) as bigint;
  // Friendbot gives each new testnet account 10,000 XLM. Merge them into the pool owner's account.
  for (let short = add + spare - held; short > 0n; short -= 9_999n * 10_000_000n) {
    const key = Keypair.random();
    await fund(server, key);
    const account: Account = await server.getAccount(key.publicKey());
    const merge = new TransactionBuilder(account, { fee: "1000", networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.accountMerge({ destination: owner.publicKey() })).setTimeout(60).build();
    merge.sign(key);
    await submit(server, merge);
  }
  const deadline = nativeToScVal(BigInt(Math.floor(Date.now() / 1000) + 300), { type: "u64" });
  const { txHash } = await signedOperation(server, owner, new Contract(SOROSWAP).call("add_liquidity",
    scAddress(XLM), scAddress(SETTLEMENT_TOKEN), scAmount(add), scAmount(add * stable / xlm + 1n), scAmount(1n), scAmount(1n),
    new Address(owner.publicKey()).toScVal(), deadline));
  console.log(JSON.stringify({ demoPoolLiquidityTx: txHash, xlm: DEPTH.toString() }));
}
