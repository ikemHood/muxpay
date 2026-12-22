import { Keypair, rpc } from "@stellar/stellar-sdk";
import type { xdr } from "@stellar/stellar-sdk";
import { prepare, submit, TESTNET_RPC, transfer, XLM } from "@muxpay/sdk/stellar";

export function testnet() {
  return new rpc.Server(process.env.RPC_URL || TESTNET_RPC);
}

export async function fund(server: rpc.Server, key: Keypair) {
  const url = new URL("https://friendbot.stellar.org");
  url.searchParams.set("addr", key.publicKey());
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    // Friendbot can decline an existing funded account.
    await server.getAccount(key.publicKey()).catch(() => {
      throw new Error(`Friendbot returned HTTP ${response.status}`);
    });
  }
}

export async function signedOperation(server: rpc.Server, key: Keypair, operation: xdr.Operation) {
  const transaction = await prepare(server, key.publicKey(), operation);
  transaction.sign(key);
  return submit(server, transaction);
}

export async function pay(server: rpc.Server, address: string, amount: bigint, token = XLM, key?: Keypair) {
  const payer = key ?? Keypair.random();
  if (!key) await fund(server, payer);
  const { txHash, ledger } = await signedOperation(
    server, payer, transfer(token, payer.publicKey(), address, amount),
  );
  return { txHash, ledger, payer: payer.publicKey() };
}
