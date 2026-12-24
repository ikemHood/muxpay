import { Address, Contract, Networks, Transaction, nativeToScVal, rpc } from "@stellar/stellar-sdk";
import { MAX_I128, prepare } from "@muxpay/sdk/stellar";
import type { Refund } from "@muxpay/sdk/types";
import type { Config } from "./config";
import { DEFAULT_MERCHANT } from "./db";
import type { RefundRow, Store } from "./db";

export class RefundError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 503) {
    super(message);
  }
}

export function makeRefunds(server: rpc.Server, store: Store, config: Config) {
  const response = (refund: RefundRow): Refund => ({
    txHash: refund.txHash, to: refund.to, amount: refund.amount, status: "pending",
    ...(refund.unsignedXdr && { unsignedXdr: refund.unsignedXdr }),
  });

  /** The server signs for the built-in vault. Any other vault's owner gets a transaction to sign and submit. */
  async function queue(id: string, requested?: string): Promise<Refund> {
    const invoice = store.invoice(id);
    const merchant = store.invoiceMerchant(id);
    if (!invoice || !merchant) throw new RefundError("Invoice not found", 404);
    const operator = merchant.id === DEFAULT_MERCHANT ? config.operator : undefined;
    if (merchant.id === DEFAULT_MERCHANT && !operator) throw new RefundError("Refunds are disabled", 503);
    if (store.usdInvoice(id)) throw new RefundError("Refunds for USD invoices require an owner withdrawal", 409);
    const pending = store.pendingRefund(merchant.vault);
    if (pending?.invoiceId === id && (requested === undefined || requested === pending.amount)) return response(pending);
    if (pending) throw new RefundError("A refund is already processing", 409);

    const remaining = BigInt(invoice.paidAmount) - BigInt(invoice.refundedAmount);
    const amount = requested === undefined ? remaining : BigInt(requested);
    if (amount <= 0n || amount > remaining || amount > MAX_I128) {
      throw new RefundError("Refund amount must fit i128 and be within the unrefunded amount", 400);
    }
    const { originalPayer: payer, remaining: payerBalance } = store.refundBalance(invoice);
    if (!payer) throw new RefundError("No matching payer for this invoice", 400);
    if (amount > payerBalance) {
      throw new RefundError("Refund amount exceeds what the original payer contributed", 400);
    }

    const source = operator?.publicKey() ?? merchant.address!;
    const operation = new Contract(merchant.vault).call(
      "refund", new Address(source).toScVal(), new Address(invoice.token).toScVal(), new Address(payer).toScVal(),
      nativeToScVal(amount, { type: "i128" }), nativeToScVal(BigInt(id), { type: "u64" }),
    );
    // A person needs longer to approve in their wallet than the server needs to submit.
    const transaction = await prepare(server, source, operation, operator ? 60 : 300);
    if (operator) transaction.sign(operator);
    const refund: RefundRow = {
      invoiceId: id, txHash: Buffer.from(transaction.hash()).toString("hex"), to: payer, amount: amount.toString(),
      status: "pending", vault: merchant.vault, envelope: operator ? transaction.toXDR() : null,
      unsignedXdr: operator ? null : transaction.toXDR(), expiresAt: Number(transaction.timeBounds?.maxTime),
    };

    store.transaction(() => {
      const current = store.invoice(id)!;
      if (current.paidAmount !== invoice.paidAmount || current.refundedAmount !== invoice.refundedAmount ||
          !store.queueRefund(refund)) throw new RefundError("Invoice changed while preparing refund", 409);
    });
    return response(refund);
  }

  async function reconcile(refund: RefundRow) {
    const result = await server.getTransaction(refund.txHash);
    if (result.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
      store.finishRefund(refund, result.status === rpc.Api.GetTransactionStatus.SUCCESS);
      return;
    }
    if (result.oldestLedgerCloseTime > refund.expiresAt) {
      if (refund.envelope) throw new Error(`Refund ${refund.txHash} is outside RPC history. Reconcile it before retrying.`);
      // Only the owner can sign another one, so freeing the slot cannot move money by itself.
      console.warn(`Refund ${refund.txHash} is outside RPC history. Check it before refunding again.`);
    }
    if (result.latestLedgerCloseTime > refund.expiresAt) {
      store.finishRefund(refund, false);
      return;
    }
    if (!refund.envelope) return;
    // Reuse the signed envelope so an ambiguous network response cannot send a second refund.
    const sent = await server.sendTransaction(new Transaction(refund.envelope, Networks.TESTNET));
    if (sent.status === "ERROR") {
      console.warn(`Refund ${refund.txHash} submission rejected: ${sent.errorResult?.result.type ?? "unknown reason"}`);
    }
  }

  async function processPending() {
    let failure: unknown;
    for (const refund of store.pendingRefunds()) await reconcile(refund).catch((error) => { failure = error; });
    if (failure) throw failure;
  }

  return { queue, processPending };
}
