import { Address, Contract, Keypair, nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";
import type { xdr } from "@stellar/stellar-sdk";
import { XLM, scAmount, scPath, scSymbol, scU32, simulate } from "@muxpay/sdk/stellar";
import { SOROSWAP } from "@muxpay/sdk/network";
import { signedOperation } from "./testnet";

const TOLERANCE_BPS = 20n;

function sqrt(value: bigint): bigint {
  if (value < 2n) return value;
  let root = 1n << BigInt(Math.ceil(value.toString(2).length / 2));
  for (;;) {
    const next = (root + value / root) / 2n;
    if (next >= root) return root;
    root = next;
  }
}

// Nobody arbitrages the demo pool, so its price goes stale as the market moves.
// Trade it back to the guard price. The owner issues mUSDC and can supply either side.
export async function repriceDemoPool(server: rpc.Server, owner: Keypair, ids: { pair: string; settlement: string; guard: string }) {
  const read = async (operation: xdr.Operation) => scValToNative(await simulate(server, operation));
  const pair = new Contract(ids.pair);
  const [reserves, token0] = await Promise.all([
    read(pair.call("get_reserves")) as Promise<[bigint, bigint]>, read(pair.call("token_0")) as Promise<string>,
  ]);
  const [xlm, stable] = token0 === XLM ? reserves : [reserves[1], reserves[0]];
  const fair = await read(new Contract(ids.guard).call("quote", scSymbol("XLM"), scSymbol("USDC"),
    scAmount(xlm), scU32(7), scU32(7))) as bigint;
  const gap = stable > fair ? stable - fair : fair - stable;
  if (gap * 10_000n <= fair * TOLERANCE_BPS) return;

  // On the curve x * y = k, the target reserve is the geometric mean of the current and fair values.
  const sellStable = stable < fair;
  const amount = sellStable ? sqrt(stable * fair) - stable : sqrt(xlm * (xlm * stable / fair)) - xlm;
  const path = sellStable ? [ids.settlement, XLM] : [XLM, ids.settlement];
  const deadline = nativeToScVal(BigInt(Math.floor(Date.now() / 1000) + 300), { type: "u64" });
  const { txHash } = await signedOperation(server, owner, new Contract(SOROSWAP).call("swap_exact_tokens_for_tokens",
    scAmount(amount), scAmount(1n), scPath(path), new Address(owner.publicKey()).toScVal(), deadline));
  console.log(JSON.stringify({ demoPoolRepriceTx: txHash, driftBps: Number(gap * 10_000n / fair), sold: sellStable ? "mUSDC" : "XLM" }));
}
