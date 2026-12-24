import { lockedValuation } from "@muxpay/sdk/quotes";
import type { TransferEvent } from "@muxpay/sdk";
import { CCTP_FORWARDER } from "@muxpay/sdk/cctp";
import type { InvoiceStatus, Payment, WebhookEvent } from "@muxpay/sdk/types";
import type { Store } from "../db";
import { paymentStatus } from "./status";

const paymentEvent: Partial<Record<InvoiceStatus, WebhookEvent["type"]>> = {
  paid: "invoice.paid",
  partial: "invoice.partially_paid",
  expired: "invoice.partially_paid",
  overpaid: "invoice.overpaid",
};

/** Transfers that arrived in a vault, and what each one does to its invoice. */
export class Payments {
  constructor(private readonly store: Store, private readonly autoConvert: string[]) {}

  list(id: string) {
    return this.store.db.prepare(`SELECT tx_hash AS txHash, event_id AS eventId, CAST(invoice_id AS TEXT) AS invoiceId,
      sender AS "from", amount, token, ledger, counted FROM payments WHERE invoice_id = ?
      ORDER BY ledger, event_id`).all(id).map(({ counted, ...payment }) =>
        ({ ...payment, ...(counted === 0 && { late: true }) }) as unknown as Payment);
  }

  record(event: TransferEvent, eventId: string, closedAt: string) {
    if (event.toMuxedId === undefined || event.amount <= 0n) return;
    const id = event.toMuxedId.toString();
    const invoice = this.store.invoices.get(id);
    if (!invoice) {
      console.warn(`Payment for unknown invoice ${id}: ${event.txHash}`);
      return;
    }
    if (Date.parse(closedAt) < Math.floor(invoice.createdAt / 1000) * 1000) {
      console.warn(`Payment predates invoice ${id}: ${event.txHash}`);
      return;
    }
    if (event.to !== this.store.merchants.ofInvoice(id)!.vault) {
      console.warn(`Payment for invoice ${id} went to another vault: ${event.txHash}`);
      return;
    }
    const inserted = this.store.db.prepare(`INSERT OR IGNORE INTO payments
      (tx_hash, event_id, invoice_id, sender, amount, token, ledger) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(event.txHash, eventId, id, event.from, event.amount.toString(), event.token, event.ledger);
    if (inserted.changes === 0) return;
    const usd = this.store.invoices.usd(id);
    let paid: bigint;
    if (usd) {
      if (!(Date.parse(closedAt) < invoice.expiresAt) || !usd.quotes.some((quote) => quote.token === event.token)) {
        this.store.db.prepare("UPDATE payments SET counted = 0 WHERE tx_hash = ? AND event_id = ?").run(event.txHash, eventId);
        return;
      }
      usd.totals[event.token] = (BigInt(usd.totals[event.token] ?? "0") + event.amount).toString();
      this.store.db.prepare("UPDATE usd_invoices SET totals = ? WHERE invoice_id = ?").run(JSON.stringify(usd.totals), id);
      if (this.autoConvert.includes(event.token)) {
        const now = Date.now();
        this.store.db.prepare(`INSERT INTO conversions (event_id, payment_tx, invoice_id, token, amount, created_at, next_attempt_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(eventId, event.txHash, id, event.token, event.amount.toString(), now, now);
      }
      paid = lockedValuation(BigInt(invoice.amount), usd.quotes, usd.totals).paid;
    } else {
      if (event.token !== invoice.token) {
        console.warn(`Unexpected token for invoice ${id}: ${event.token}`);
        return;
      }
      paid = BigInt(invoice.paidAmount) + event.amount;
    }
    // CCTP amounts have one decimal less, so payers round up. That remainder is not an overpayment.
    const excess = paid - BigInt(invoice.amount);
    if (event.from === CCTP_FORWARDER && excess > 0n && excess <= 10n) paid = BigInt(invoice.amount);
    const status = paymentStatus(BigInt(invoice.amount), paid, BigInt(invoice.refundedAmount), invoice.expiresAt <= Date.now());
    this.store.db.prepare("UPDATE invoices SET paid_amount = ?, status = ? WHERE id = ?").run(paid.toString(), status, id);
    const type = paymentEvent[status];
    if (type) {
      this.store.webhooks.enqueue({
        type, invoiceId: id, txHash: event.txHash,
        amount: event.amount.toString(), token: event.token, status,
      });
    }
  }
}
