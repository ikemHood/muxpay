import { Account, Keypair, Networks, Operation, StrKey, TransactionBuilder, authorizeEntry, rpc, xdr } from "@stellar/stellar-sdk";
import { createEd25519Signer } from "@x402/stellar";
import { transfer } from "@muxpay/sdk/stellar";
import { STELLAR_NETWORK } from "@muxpay/sdk/x402";

/** Signs for the agent wallet contract with the agent's key. */
export function walletSigner(wallet: string, secret: string) {
  const key = Keypair.fromSecret(secret);
  const signer = createEd25519Signer(secret, STELLAR_NETWORK);
  return {
    address: wallet,
    signAuthEntry: signer.signAuthEntry,
    authorizeEntry: (entry: Parameters<typeof authorizeEntry>[0], _signer: Parameters<typeof authorizeEntry>[1],
      expiration: number, network: string, address?: string) =>
      authorizeEntry(entry, async (_preimage, hash) => ({
        signatureScVal: xdr.ScVal.scvBytes(key.sign(hash)),
      }), expiration, network, address),
  };
}

// The host wraps a rejected custom-account authorization in Auth/InvalidAction.
// Read the contract error from the signed simulation's diagnostic events.
export async function simulateWalletTransfer(
  stellar: rpc.Server, wallet: string, secret: string, token: string, to: string, amount: bigint,
) {
  const source = new Account(StrKey.encodeEd25519PublicKey(Buffer.alloc(32)), "0");
  const build = (operation: xdr.Operation) => new TransactionBuilder(source, {
    fee: "100", networkPassphrase: Networks.TESTNET,
  }).addOperation(operation).setTimeout(30).build();
  const tx = build(transfer(token, wallet, to, amount));
  const first = await stellar.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(first) || !first.result?.auth.length) return first;
  const signer = walletSigner(wallet, secret);
  const auth = await Promise.all(first.result.auth.map((entry) => signer.authorizeEntry(
    entry, Keypair.fromSecret(secret), first.latestLedger + 6, Networks.TESTNET, wallet,
  )));
  const op = tx.operations[0];
  if (op.type !== "invokeHostFunction") throw new Error("Expected wallet transfer");
  return stellar.simulateTransaction(build(Operation.invokeHostFunction({ ...op, auth })));
}

export function walletRejection(result: rpc.Api.SimulateTransactionResponse): string | undefined {
  if (!rpc.Api.isSimulationError(result)) return undefined;
  const codes = ["", "BudgetExceeded", "MerchantNotAllowed", "NotAllowed", "Paused", "NoBudget"];
  for (const diagnostic of result.events) {
    const body = diagnostic.event.body.v0;
    for (const value of [...body.topics, body.data]) {
      if (value.type === "scvError" && value.error.type === "sceContract" && codes[value.error.contractCode]) {
        return codes[value.error.contractCode];
      }
    }
  }
}
