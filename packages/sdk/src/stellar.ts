import {
  Account, Address, Contract, Networks, StrKey, TransactionBuilder, nativeToScVal, rpc,
} from "@stellar/stellar-sdk";
import type { Transaction, xdr } from "@stellar/stellar-sdk";

import { MAX_I128 } from "./amount";

export { MAX_I128 };
export { TESTNET_RPC, USDC, XLM } from "./network";

export function isTokenAmount(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d{0,38}$/.test(value) && BigInt(value) <= MAX_I128;
}

export function transfer(token: string, from: string, to: string, amount: bigint) {
  return new Contract(token).call(
    "transfer", new Address(from).toScVal(), new Address(to).toScVal(),
    nativeToScVal(amount, { type: "i128" }),
  );
}

export async function prepare(server: rpc.Server, source: string, operation: xdr.Operation, timeoutSec = 60): Promise<Transaction> {
  const account = await server.getAccount(source);
  const transaction = new TransactionBuilder(account, { fee: "1000", networkPassphrase: Networks.TESTNET })
    .addOperation(operation).setTimeout(timeoutSec).build();
  return server.prepareTransaction(transaction);
}

export async function submit(server: rpc.Server, transaction: Transaction) {
  const sent = await server.sendTransaction(transaction);
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
    throw new Error(`Transaction rejected (${sent.status}): ${sent.hash}`);
  }
  const result = await server.pollTransaction(sent.hash, { attempts: 20 });
  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Transaction ${result.status}: ${sent.hash}`);
  }
  return result;
}

export const scAddress = (value: string) => new Address(value).toScVal();
export const scSymbol = (value: string) => nativeToScVal(value, { type: "symbol" });
export const scAmount = (value: bigint) => nativeToScVal(value, { type: "i128" });
export const scU32 = (value: number) => nativeToScVal(value, { type: "u32" });
export const scPath = (values: string[]) => nativeToScVal(values.map(scAddress));

export class SimulationError extends Error {}

export async function simulate(server: rpc.Server, operation: xdr.Operation, source?: string) {
  // Simulations have no signature and advance no account sequence.
  const account = new Account(source ?? StrKey.encodeEd25519PublicKey(Buffer.alloc(32)), "0");
  const tx = new TransactionBuilder(account, { fee: "1000", networkPassphrase: Networks.TESTNET })
    .addOperation(operation).setTimeout(60).build();
  const result = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(result)) throw new SimulationError(result.error);
  if (!result.result) throw new Error("Simulation returned no value");
  return result.result.retval;
}
