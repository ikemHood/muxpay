import type { SQLOutputValue } from "node:sqlite";
import { lockedValuation } from "@muxpay/sdk/quotes";
import { CCTP_FORWARDER } from "@muxpay/sdk/cctp";
import type { PaymentRefund, Refund } from "@muxpay/sdk/types";
import type { Store } from "../db";
import { paymentStatus } from "./status";
import { dropNulls } from "./rows";
import type { InvoiceRow, RefundRow } from "./rows";

const selectRefunds = `SELECT tx_hash AS txHash, CAST(invoice_id AS TEXT) AS invoiceId, recipient AS "to",
  amount, coalesce(token, (SELECT token FROM invoices WHERE id = invoice_id)) AS token, status, vault, envelope,
  unsigned_xdr AS unsignedXdr, expires_at AS expiresAt, event_id AS eventId, payout_token AS payoutToken FROM refunds`;

/** Money going back to customers. */
export class Refunds {
  constructor(private readonly store: Store) {}

  list(id: string): Refund[] {
    return (this.store.db.prepare(`SELECT tx_hash AS txHash, recipient AS "to", amount,
      coalesce(token, (SELECT token FROM invoices WHERE id = invoice_id)) AS token, status, event_id AS eventId,
      payout_token AS payoutToken, payout_amount AS payoutAmount FROM refunds WHERE invoice_id = ? ORDER BY rowid DESC`)
      .all(id) as (Record<string, SQLOutputValue> & Refund)[]).map(dropNulls);
  }

  balance(invoice: InvoiceRow, payments = this.store.payments.list(invoice.id)) {
    if (this.store.invoices.usd(invoice.id)) return { originalPayer: undefined, remaining: 0n };
    const matching = payments.filter((payment) => payment.token === invoice.token &&
      // Circle's forwarder is not the payer. Refunding it would strand the money.
      payment.from !== CCTP_FORWARDER);
    const originalPayer = matching[0]?.from;
    let remaining = -BigInt(invoice.refundedAmount);
    for (const payment of matching) {
      if (payment.from === originalPayer) remaining += BigInt(payment.amount);
    }
    return { originalPayer, remaining: remaining > 0n ? remaining : 0n };
  }

  /** How each payment on a dollar invoice can be returned: as it came, or by swapping its proceeds back. */
  options(id: string, canSwap: boolean): PaymentRefund[] {
    const rows = this.store.db.prepare(`SELECT p.event_id AS eventId, p.sender AS "to", p.token, p.amount,
      c.status AS conversion, c.tx_hash AS conversionTx, c.amount_out AS amountOut, c.output_token AS outputToken,
      (SELECT status FROM refunds r WHERE r.event_id = p.event_id AND r.status != 'failed') AS refund
      FROM payments p LEFT JOIN conversions c ON c.event_id = p.event_id
      WHERE p.invoice_id = ? ORDER BY p.ledger, p.event_id`).all(id) as Record<string, string | null>[];
    return rows.map((row) => {
      const payment = { eventId: row.eventId!, to: row.to!, token: row.token! };
      const no = (unavailable: PaymentRefund["unavailable"]) => ({ ...payment, unavailable });
      if (row.refund) return no(row.refund === "pending" ? "processing" : "refunded");
      // Circle's forwarder is not the customer. Refunding it would strand the money.
      if (payment.to === CCTP_FORWARDER) return no("cross_chain");
      if (row.conversion === "skipped") return no("proceeds_unknown");
      if (row.conversion === "pending" && row.conversionTx) return no("converting");
      if (row.conversion !== "succeeded") return { ...payment, spend: { token: payment.token, amount: row.amount! } };
      return canSwap ? { ...payment, spend: { token: row.outputToken!, amount: row.amountOut! } } : no("swap_disabled");
    });
  }

  /** The dollars each unrefunded payment counted for. The last one takes the rounding remainder. */
  private paymentValue(invoice: InvoiceRow, eventId: string) {
    const usd = this.store.invoices.usd(invoice.id)!;
    const open = this.store.db.prepare(`SELECT event_id AS eventId, token, amount FROM payments p WHERE invoice_id = ? AND counted = 1
      AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.event_id = p.event_id AND r.status = 'succeeded' AND r.event_id != ?)`)
      .all(invoice.id, eventId) as { eventId: string; token: string; amount: string }[];
    const payment = open.find((row) => row.eventId === eventId);
    if (!payment) return 0n;
    const remaining = BigInt(invoice.paidAmount) - BigInt(invoice.refundedAmount);
    if (open.length === 1) return remaining;
    const { paid } = lockedValuation(BigInt(invoice.amount), usd.quotes, { [payment.token]: payment.amount });
    return paid < remaining ? paid : remaining;
  }

  pendingFor(vault: string) {
    return this.store.db.prepare(selectRefunds + " WHERE status = 'pending' AND vault = ?").get(vault) as RefundRow | undefined;
  }

  pending() {
    return this.store.db.prepare(selectRefunds + " WHERE status = 'pending' ORDER BY rowid").all() as unknown as RefundRow[];
  }

  queue(refund: RefundRow) {
    return this.store.db.prepare(`INSERT OR IGNORE INTO refunds
      (tx_hash, invoice_id, recipient, amount, token, vault, envelope, unsigned_xdr, expires_at, event_id, payout_token)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(refund.txHash, refund.invoiceId, refund.to, refund.amount, refund.token, refund.vault, refund.envelope,
        refund.unsignedXdr, refund.expiresAt, refund.eventId, refund.payoutToken).changes !== 0;
  }

  finish(refund: RefundRow, success: boolean, payoutAmount: string | null = null) {
    this.store.transaction(() => {
      const updated = this.store.db.prepare(`UPDATE refunds SET status = ?, payout_amount = ?, envelope = NULL,
        unsigned_xdr = NULL WHERE tx_hash = ? AND status = 'pending'`).run(success ? "succeeded" : "failed", payoutAmount, refund.txHash);
      if (!success || updated.changes === 0) return;
      const invoice = this.store.invoices.get(refund.invoiceId)!;
      const value = refund.eventId ? this.paymentValue(invoice, refund.eventId) : BigInt(refund.amount);
      const refunded = BigInt(invoice.refundedAmount) + value;
      if (refund.eventId) {
        this.store.db.prepare("UPDATE conversions SET status = 'skipped', reason = 'Refunded' WHERE event_id = ? AND status = 'pending'")
          .run(refund.eventId);
      }
      const status = paymentStatus(BigInt(invoice.amount), BigInt(invoice.paidAmount), refunded, invoice.expiresAt <= Date.now());
      this.store.db.prepare("UPDATE invoices SET refunded_amount = ?, status = ? WHERE id = ?")
        .run(refunded.toString(), status, invoice.id);
      this.store.webhooks.enqueue({
        type: "invoice.refunded", invoiceId: invoice.id, txHash: refund.txHash,
        amount: refund.amount, token: refund.token, status,
      });
    });
  }
}
