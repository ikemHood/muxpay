import { Address, Contract, Networks, Transaction, nativeToScVal, rpc } from "@stellar/stellar-sdk";
import { MAX_I128, prepare } from "@muxpay/sdk/stellar";
import type { Refund } from "@muxpay/sdk/types";
import type { Config } from "./config";
import type { Store } from "./db";

export class RefundError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 503) {
    super(message);
  }
}

export function makeRefunds(server: rpc.Server, store: Store, config: Config) {
  async function queue(id: string, requested?: string): Promise<Refund> {
    const { operator } = config;
    if (!operator) throw new RefundError("Refunds are disabled", 503);
    const invoice = store.invoice(id);
    if (!invoice) throw new RefundError("Invoice not found", 404);
    if (store.usdInvoice(id)) throw new RefundError("Refunds for USD invoices require an owner withdrawal", 409);
    const pending = store.pendingRefund();
    if (pending?.invoiceId === id && (requested === undefined || requested === pending.amount)) {
      return { txHash: pending.txHash, to: pending.to, amount: pending.amount, status: "pending" };
    }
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

    const source = operator.publicKey();
    const operation = new Contract(config.vault).call(
      "refund", new Address(source).toScVal(), new Address(invoice.token).toScVal(), new Address(payer).toScVal(),
      nativeToScVal(amount, { type: "i128" }), nativeToScVal(BigInt(id), { type: "u64" }),
    );
    const transaction = await prepare(server, source, operation);
    transaction.sign(operator);
    const refund = {
      invoiceId: id, txHash: Buffer.from(transaction.hash()).toString("hex"), to: payer, amount: amount.toString(),
      status: "pending" as const, envelope: transaction.toXDR(), expiresAt: Number(transaction.timeBounds?.maxTime),
    };

    store.transaction(() => {
      const current = store.invoice(id)!;
      if (current.paidAmount !== invoice.paidAmount || current.refundedAmount !== invoice.refundedAmount ||
          !store.queueRefund(refund)) throw new RefundError("Invoice changed while preparing refund", 409);
    });
    return { txHash: refund.txHash, to: refund.to, amount: refund.amount, status: refund.status };
  }

  async function processPending() {
    const refund = store.pendingRefund();
    if (!refund?.envelope) return;
    const result = await server.getTransaction(refund.txHash);
    if (result.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
      store.finishRefund(refund, result.status === rpc.Api.GetTransactionStatus.SUCCESS);
      return;
    }
    if (result.oldestLedgerCloseTime > refund.expiresAt) {
      throw new Error(`Refund ${refund.txHash} is outside RPC history. Reconcile it before retrying.`);
    }
    if (result.latestLedgerCloseTime > refund.expiresAt) {
      store.finishRefund(refund, false);
      return;
    }
    // Reuse the signed envelope so an ambiguous network response cannot send a second refund.
    const sent = await server.sendTransaction(new Transaction(refund.envelope, Networks.TESTNET));
    if (sent.status === "ERROR") {
      console.warn(`Refund ${refund.txHash} submission rejected: ${sent.errorResult?.result.type ?? "unknown reason"}`);
    }
  }

  return { queue, processPending };
}
