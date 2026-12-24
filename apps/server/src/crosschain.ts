import { Address, Contract, FeeBumpTransaction, Networks, TransactionBuilder, nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";
import type { Keypair } from "@stellar/stellar-sdk";
import type { TransferEvent } from "@muxpay/sdk";
import {
  ARC_DOMAIN, ARC_RPC, ARC_TOKEN_MESSENGER, CCTP_FORWARDER, CCTP_TRANSMITTER, forwarderBytes32, hexToBytes, IRIS_API, parseCctpMessage, STELLAR_DOMAIN,
} from "@muxpay/sdk/cctp";
import { prepare, simulate, submit } from "@muxpay/sdk/stellar";
import type { CrossChainTransfer } from "@muxpay/sdk/types";
import type { Store, TransferRow } from "./db";
import { makeLock } from "./vaults";

const GIVE_UP_MS = 30 * 60_000;
const MAX_OPEN = 100;

export class CrossChainError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 429) { super(message); }
}

/** Finds the invoice for USDC that Circle's forwarder paid to the vault, using only the message Circle attested. */
export async function deliveredInvoice(server: rpc.Server, vault: string, payment: TransferEvent): Promise<bigint | undefined> {
  const result = await server.getTransaction(payment.txHash);
  if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    if (result.oldestLedger <= payment.ledger) throw new Error(`Transaction ${payment.txHash} is not available yet`);
    console.warn(`Cross-chain payment ${payment.txHash} is outside RPC history`);
    return;
  }
  try {
    const envelope = TransactionBuilder.fromXDR(result.envelopeXdr.toXDR("base64"), Networks.TESTNET);
    const [operation] = (envelope instanceof FeeBumpTransaction ? envelope.innerTransaction : envelope).operations;
    if (operation.type !== "invokeHostFunction" || operation.func.type !== "hostFunctionTypeInvokeContract") {
      throw new Error("not a contract call");
    }
    const call = operation.func.invokeContract;
    if (Address.fromScAddress(call.contractAddress).toString() !== CCTP_FORWARDER ||
        call.functionName.toString() !== "mint_and_forward") throw new Error("not a direct forwarder call");
    const message = parseCctpMessage(scValToNative(call.args[0]) as Uint8Array);
    if (message.forwardRecipient !== vault || message.minted !== payment.amount) throw new Error("message does not match the transfer");
    if (message.invoiceId === undefined) throw new Error("no invoice ID");
    return message.invoiceId;
  } catch (error) {
    console.warn(`Cross-chain payment ${payment.txHash} has no usable invoice:`, error instanceof Error ? error.message : error);
  }
}

/** Whether an Arc transaction burned USDC through Circle. Undefined while Arc has no record of it. */
async function isBurn(hash: string): Promise<boolean | undefined> {
  const response = await fetch(ARC_RPC, {
    method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [hash] }),
  });
  const body = await response.json() as { result?: { status: string; logs: { address: string }[] } | null };
  if (body.result === undefined) throw new Error(`Arc returned HTTP ${response.status} without a receipt`);
  return body.result ? body.result.status === "0x1" &&
    body.result.logs.some(({ address }) => address.toLowerCase() === ARC_TOKEN_MESSENGER.toLowerCase()) : undefined;
}

/** Completes transfers that payers burned on another chain. The watcher credits them when they arrive. */
export function makeCrossChain(server: rpc.Server, store: Store, relayer: Keypair, lock = makeLock()) {
  const bytes = (value: Uint8Array) => nativeToScVal(value, { type: "bytes" });

  async function register(invoiceId: string, sourceDomain: unknown, burn: unknown): Promise<CrossChainTransfer> {
    if (sourceDomain !== ARC_DOMAIN || typeof burn !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(burn)) {
      throw new CrossChainError("Supply a supported sourceDomain and a burn transaction hash", 400);
    }
    if (!store.invoices.get(invoiceId)) throw new CrossChainError("Invoice not found", 404);
    const burnTxHash = burn.toLowerCase();
    // Rows are per invoice, so nobody can block a payment by claiming its burn for a different invoice first.
    const saved = () => store.transfers.list(invoiceId).find((transfer) => transfer.burnTxHash === burnTxHash);
    const existing = saved();
    if (existing && existing.status !== "failed") return existing;
    // Only a real burn may take a slot, so made-up hashes cannot crowd out customers. If Arc is down, let Circle decide.
    const burned = await isBurn(burnTxHash).catch((error) => {
      console.warn(`Could not check burn ${burnTxHash} on Arc:`, error instanceof Error ? error.message : error);
      return true;
    });
    if (burned === undefined) throw new CrossChainError("Arc has no record of this transaction yet. Try again shortly", 404);
    if (burned && store.transfers.countOpen() >= MAX_OPEN) {
      throw new CrossChainError("Too many transfers in progress. Try again shortly", 429);
    }
    store.transfers.save(sourceDomain, burnTxHash, invoiceId);
    if (!burned) {
      store.transfers.update({ sourceDomain, burnTxHash, invoiceId }, "failed", null, "This transaction did not send USDC through Circle");
    }
    return saved()!;
  }

  async function deliver(row: TransferRow) {
    const response = await fetch(`${IRIS_API}/v2/messages/${row.sourceDomain}?transactionHash=${row.burnTxHash}`,
      { signal: AbortSignal.timeout(10_000) });
    if (!response.ok && response.status !== 404) throw new Error(`Circle returned HTTP ${response.status}`);
    const attested = response.ok
      ? (await response.json() as { messages?: { status: string; message: string; attestation: string }[] }).messages?.[0] : undefined;
    if (attested?.status !== "complete") {
      if (!attested && Date.now() - row.createdAt > GIVE_UP_MS) store.transfers.update(row, "failed", null, "Circle has no record of this transfer");
      return;
    }
    const encoded = hexToBytes(attested.message);
    let message: ReturnType<typeof parseCctpMessage> | undefined;
    try { message = parseCctpMessage(encoded); } catch { /* Any CCTP transfer can be submitted here. */ }
    if (!message || message.sourceDomain !== row.sourceDomain || message.destinationDomain !== STELLAR_DOMAIN ||
        message.mintRecipient !== forwarderBytes32 || message.destinationCaller !== forwarderBytes32 ||
        message.forwardRecipient !== store.merchants.ofInvoice(row.invoiceId)!.vault || message.invoiceId !== BigInt(row.invoiceId)) {
      store.transfers.update(row, "failed", null, "This transfer does not pay this invoice");
      return;
    }
    const { nonce } = message;
    await lock(async () => {
      // Circle accepts each nonce once, which also makes a retry after a lost response safe.
      if (scValToNative(await simulate(server, new Contract(CCTP_TRANSMITTER).call("is_nonce_used", bytes(nonce))))) {
        const ours = row.txHash && (await server.getTransaction(row.txHash)).status === rpc.Api.GetTransactionStatus.SUCCESS;
        store.transfers.update(row, "delivered", ours ? row.txHash : null);
        return;
      }
      const transaction = await prepare(server, relayer.publicKey(),
        new Contract(CCTP_FORWARDER).call("mint_and_forward", bytes(encoded), bytes(hexToBytes(attested.attestation))));
      transaction.sign(relayer);
      const txHash = Buffer.from(transaction.hash()).toString("hex");
      store.transfers.update(row, "delivering", txHash);
      await submit(server, transaction);
      store.transfers.update(row, "delivered", txHash);
    });
  }

  async function processPending() {
    for (const row of store.transfers.due()) {
      store.transfers.delay(row);
      await deliver(row).catch((error) => console.error(`Cross-chain transfer ${row.burnTxHash}`, error));
    }
  }

  return { register, processPending };
}
