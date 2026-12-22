import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { lockedValuation } from "@muxpay/sdk/quotes";
import type { TransferEvent } from "@muxpay/sdk";
import type { Invoice, InvoiceStatus, Payment, Refund, WebhookEvent, LockedQuote } from "@muxpay/sdk/types";

export type InvoiceRow = Omit<Invoice, "address" | "payUri" | "metadata" | "currency" | "amountUsd" | "quotes" | "dueQuotes"> & { metadata: string };
export interface RefundRow extends Refund {
  invoiceId: string;
  envelope: string | null;
  expiresAt: number;
}
export interface Cursor { ledger: number; token: string }
export interface Delivery { id: string; body: string; attempts: number }

export function paymentStatus(
  amount: bigint, paid: bigint, refunded = 0n, expired = false,
): InvoiceStatus {
  if (refunded > 0n && refunded >= paid) return "refunded";
  if (paid > amount) return "overpaid";
  if (paid === amount) return "paid";
  if (expired) return "expired";
  return paid > 0n ? "partial" : "pending";
}

const paymentEvent: Partial<Record<InvoiceStatus, WebhookEvent["type"]>> = {
  paid: "invoice.paid",
  partial: "invoice.partially_paid",
  expired: "invoice.partially_paid",
  overpaid: "invoice.overpaid",
};

const selectInvoices = `SELECT CAST(id AS TEXT) AS id, amount, token, description, status,
  paid_amount AS paidAmount, refunded_amount AS refundedAmount, created_at AS createdAt,
  expires_at AS expiresAt, metadata FROM invoices`;
const selectRefunds = `SELECT tx_hash AS txHash, CAST(invoice_id AS TEXT) AS invoiceId, recipient AS "to",
  amount, status, envelope, expires_at AS expiresAt FROM refunds`;

export class Store {
  constructor(readonly db: DatabaseSync, vault: string, private readonly webhooks = false) {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS invoices (
        id INTEGER PRIMARY KEY, amount TEXT NOT NULL, token TEXT NOT NULL,
        description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        paid_amount TEXT NOT NULL DEFAULT '0', refunded_amount TEXT NOT NULL DEFAULT '0',
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, metadata TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE IF NOT EXISTS usd_invoices (
        invoice_id INTEGER PRIMARY KEY REFERENCES invoices(id),
        quotes TEXT NOT NULL, totals TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE IF NOT EXISTS payments (
        tx_hash TEXT NOT NULL, event_id TEXT NOT NULL, invoice_id INTEGER NOT NULL REFERENCES invoices(id),
        sender TEXT NOT NULL, amount TEXT NOT NULL, token TEXT NOT NULL, ledger INTEGER NOT NULL,
        PRIMARY KEY (tx_hash, event_id)
      );
      CREATE INDEX IF NOT EXISTS payments_invoice ON payments(invoice_id);
      CREATE TABLE IF NOT EXISTS refunds (
        tx_hash TEXT PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id),
        recipient TEXT NOT NULL, amount TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        envelope TEXT, expires_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_pending_refund ON refunds(status) WHERE status = 'pending';
      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id TEXT PRIMARY KEY, body TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL, delivered_at INTEGER, failed_at INTEGER, last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS cursor (
        id INTEGER PRIMARY KEY CHECK (id = 1), vault TEXT NOT NULL, ledger INTEGER, token TEXT
      );
    `);
    db.prepare("INSERT OR IGNORE INTO cursor(id, vault) VALUES (1, ?)").run(vault);
    if (db.prepare("SELECT vault FROM cursor WHERE id = 1").get()?.vault !== vault) {
      throw new Error("DB_PATH belongs to a different vault. Use a new database for this vault.");
    }
  }

  transaction<T>(write: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  create(amount: string, token: string, description: string, expiresInSec: number, quotes?: LockedQuote[]) {
    return this.transaction(() => this.insertInvoice(amount, token, description, expiresInSec, quotes));
  }

  private insertInvoice(amount: string, token: string, description: string, expiresInSec: number, quotes?: LockedQuote[]) {
    const now = Date.now();
    const insert = this.db.prepare(`INSERT OR IGNORE INTO invoices
      (id, amount, token, description, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)
      RETURNING CAST(id AS TEXT) AS id`);
    for (;;) {
      const id = (randomBytes(8).readBigUInt64BE() >> 1n) || 1n;
      const invoice = insert.get(id, amount, token, description, now, now + expiresInSec * 1000);
      if (invoice) {
        if (quotes) this.db.prepare("INSERT INTO usd_invoices (invoice_id, quotes) VALUES (?, ?)").run(id, JSON.stringify(quotes));
        return invoice as { id: string };
      }
    }
  }

  invoice(id: string) {
    return this.db.prepare(selectInvoices + " WHERE id = ?").get(id) as InvoiceRow | undefined;
  }

  invoices() {
    return this.db.prepare(selectInvoices + " ORDER BY created_at DESC, id DESC").all() as InvoiceRow[];
  }

  payments(id: string) {
    return this.db.prepare(`SELECT tx_hash AS txHash, event_id AS eventId, CAST(invoice_id AS TEXT) AS invoiceId,
      sender AS "from", amount, token, ledger FROM payments WHERE invoice_id = ?
      ORDER BY ledger, event_id`).all(id) as (Record<string, SQLOutputValue> & Payment)[];
  }

  usdInvoice(id: string) {
    const row = this.db.prepare("SELECT quotes, totals FROM usd_invoices WHERE invoice_id = ?")
      .get(id) as { quotes: string; totals: string } | undefined;
    return row && { quotes: JSON.parse(row.quotes) as LockedQuote[], totals: JSON.parse(row.totals) as Record<string, string> };
  }

  refundBalance(invoice: InvoiceRow, payments = this.payments(invoice.id)) {
    if (this.usdInvoice(invoice.id)) return { originalPayer: undefined, remaining: 0n };
    const matching = payments.filter((payment) => payment.token === invoice.token);
    const originalPayer = matching[0]?.from;
    let remaining = -BigInt(invoice.refundedAmount);
    for (const payment of matching) {
      if (payment.from === originalPayer) remaining += BigInt(payment.amount);
    }
    return { originalPayer, remaining: remaining > 0n ? remaining : 0n };
  }

  expire() {
    this.db.prepare(`UPDATE invoices SET status = 'expired' WHERE status IN ('pending', 'partial')
      AND expires_at <= ?`).run(Date.now());
  }

  cursor() {
    return this.db.prepare("SELECT ledger, token FROM cursor WHERE id = 1 AND token IS NOT NULL")
      .get() as Cursor | undefined;
  }

  saveCursor(cursor: Cursor) {
    this.db.prepare("UPDATE cursor SET ledger = ?, token = ? WHERE id = 1").run(cursor.ledger, cursor.token);
  }

  recordPayment(event: TransferEvent, eventId: string, closedAt: string) {
    if (event.toMuxedId === undefined || event.amount <= 0n) return;
    const id = event.toMuxedId.toString();
    const invoice = this.invoice(id);
    if (!invoice) {
      console.warn(`Payment for unknown invoice ${id}: ${event.txHash}`);
      return;
    }
    if (Date.parse(closedAt) < Math.floor(invoice.createdAt / 1000) * 1000) {
      console.warn(`Payment predates invoice ${id}: ${event.txHash}`);
      return;
    }
    const inserted = this.db.prepare(`INSERT OR IGNORE INTO payments
      (tx_hash, event_id, invoice_id, sender, amount, token, ledger) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(event.txHash, eventId, id, event.from, event.amount.toString(), event.token, event.ledger);
    if (inserted.changes === 0) return;
    const usd = this.usdInvoice(id);
    let paid: bigint;
    if (usd) {
      if (!(Date.parse(closedAt) < invoice.expiresAt) || !usd.quotes.some((quote) => quote.token === event.token)) return;
      usd.totals[event.token] = (BigInt(usd.totals[event.token] ?? "0") + event.amount).toString();
      this.db.prepare("UPDATE usd_invoices SET totals = ? WHERE invoice_id = ?").run(JSON.stringify(usd.totals), id);
      paid = lockedValuation(BigInt(invoice.amount), usd.quotes, usd.totals).paid;
    } else {
      if (event.token !== invoice.token) {
        console.warn(`Unexpected token for invoice ${id}: ${event.token}`);
        return;
      }
      paid = BigInt(invoice.paidAmount) + event.amount;
    }
    const status = paymentStatus(BigInt(invoice.amount), paid, BigInt(invoice.refundedAmount), invoice.expiresAt <= Date.now());
    this.db.prepare("UPDATE invoices SET paid_amount = ?, status = ? WHERE id = ?").run(paid.toString(), status, id);
    const type = paymentEvent[status];
    if (type) {
      this.enqueue({
        type, invoiceId: id, txHash: event.txHash,
        amount: event.amount.toString(), token: event.token, status,
      });
    }
  }

  refunds(id: string): Refund[] {
    return this.db.prepare(`SELECT tx_hash AS txHash, recipient AS "to", amount, status
      FROM refunds WHERE invoice_id = ? ORDER BY rowid DESC`).all(id) as (Record<string, SQLOutputValue> & Refund)[];
  }

  pendingRefund() {
    return this.db.prepare(selectRefunds + " WHERE status = 'pending'").get() as RefundRow | undefined;
  }

  queueRefund(refund: RefundRow) {
    return this.db.prepare(`INSERT OR IGNORE INTO refunds
      (tx_hash, invoice_id, recipient, amount, envelope, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(refund.txHash, refund.invoiceId, refund.to, refund.amount, refund.envelope, refund.expiresAt).changes !== 0;
  }

  finishRefund(refund: RefundRow, success: boolean) {
    this.transaction(() => {
      const updated = this.db.prepare(`UPDATE refunds SET status = ?, envelope = NULL
        WHERE tx_hash = ? AND status = 'pending'`).run(success ? "succeeded" : "failed", refund.txHash);
      if (!success || updated.changes === 0) return;
      const invoice = this.invoice(refund.invoiceId)!;
      const refunded = BigInt(invoice.refundedAmount) + BigInt(refund.amount);
      const status = paymentStatus(BigInt(invoice.amount), BigInt(invoice.paidAmount), refunded, invoice.expiresAt <= Date.now());
      this.db.prepare("UPDATE invoices SET refunded_amount = ?, status = ? WHERE id = ?")
        .run(refunded.toString(), status, invoice.id);
      this.enqueue({
        type: "invoice.refunded", invoiceId: invoice.id, txHash: refund.txHash,
        amount: refund.amount, token: invoice.token, status,
      });
    });
  }

  private enqueue(event: Omit<WebhookEvent, "id">) {
    if (!this.webhooks) return;
    const id = randomUUID();
    this.db.prepare("INSERT INTO webhook_deliveries (id, body, next_attempt_at) VALUES (?, ?, ?)")
      .run(id, JSON.stringify({ id, ...event }), Date.now());
  }

  deliveries() {
    return this.db.prepare(`SELECT id, body, attempts FROM webhook_deliveries
      WHERE delivered_at IS NULL AND failed_at IS NULL AND next_attempt_at <= ? ORDER BY rowid LIMIT 25`)
      .all(Date.now()) as (Record<string, SQLOutputValue> & Delivery)[];
  }

  finishDelivery(delivery: Delivery, error?: string) {
    const attempts = delivery.attempts + 1;
    const now = Date.now();
    const next = now + Math.min(300_000, 5000 * 2 ** (attempts - 1));
    this.db.prepare(`UPDATE webhook_deliveries SET attempts = ?, next_attempt_at = ?, delivered_at = ?,
      failed_at = ?, last_error = ? WHERE id = ?`)
      .run(attempts, next, error ? null : now, error && attempts >= 8 ? now : null, error ?? null, delivery.id);
  }
}
