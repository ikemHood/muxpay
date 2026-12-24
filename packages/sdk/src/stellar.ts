import {
  Account, Address, Asset, Contract, Keypair, Networks, Operation, StrKey, TransactionBuilder, hash, nativeToScVal, rpc,
  scValToNative, xdr,
} from "@stellar/stellar-sdk";
import type { Transaction } from "@stellar/stellar-sdk";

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
  // Simulations have no signature and advance no account sequence. Browsers run this, and they have no Buffer global.
  const account = new Account(source ?? StrKey.encodeEd25519PublicKey(new Uint8Array(32) as Buffer), "0");
  const tx = new TransactionBuilder(account, { fee: "1000", networkPassphrase: Networks.TESTNET })
    .addOperation(operation).setTimeout(60).build();
  const result = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(result)) throw new SimulationError(result.error);
  if (!result.result) throw new Error("Simulation returned no value");
  return result.result.retval;
}

/** The transaction `owner` must sign before it can hold `token`, or undefined when it already can. */
export async function trustlineFor(server: rpc.Server, owner: string, token: string, timeoutSec = 60) {
  // Asset contracts for issued assets are named CODE:ISSUER. Other tokens need no trustline.
  const [code, issuer] = String(scValToNative(await simulate(server, new Contract(token).call("name")))).split(":");
  if (!issuer || issuer === owner || !StrKey.isValidEd25519PublicKey(issuer)) return undefined;
  const asset = new Asset(code, issuer);
  if (asset.contractId(Networks.TESTNET) !== token) return undefined;
  const { entries } = await server.getLedgerEntries(xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({
    accountId: Keypair.fromPublicKey(owner).xdrAccountId(), asset: asset.toTrustLineXDRObject(),
  })));
  if (entries.length) return undefined;
  return new TransactionBuilder(await server.getAccount(owner), { fee: "1000", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.changeTrust({ asset })).setTimeout(timeoutSec).build();
}

/** The address a testnet contract gets when `deployer` creates it with `salt`. */
export function contractAddress(deployer: string, salt: Uint8Array) {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({
    networkId: hash(Buffer.from(Networks.TESTNET)),
    contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
      new xdr.ContractIdPreimageFromAddress({ address: new Address(deployer).toScAddress(), salt })),
  }));
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

export function vaultArgs(vault: {
  owner: string; operator: string; guard: string; router: string; settlement: string; tokenKeys: Record<string, string>;
}) {
  return [
    ...[vault.owner, vault.operator, vault.guard, vault.router, vault.settlement].map(scAddress),
    scSymbol("USDC"),
    xdr.ScVal.scvVec(Object.entries(vault.tokenKeys)
      .map(([token, key]) => xdr.ScVal.scvVec([scAddress(token), scSymbol(key)]))),
  ];
}
