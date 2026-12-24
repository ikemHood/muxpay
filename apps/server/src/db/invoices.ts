import { randomBytes } from "node:crypto";
import type { LockedQuote } from "@muxpay/sdk/types";
import type { Store } from "../db";
import { DEFAULT_MERCHANT } from "./rows";
import type { InvoiceRow } from "./rows";

const selectInvoices = `SELECT CAST(id AS TEXT) AS id, amount, token, description, status,
  paid_amount AS paidAmount, refunded_amount AS refundedAmount, created_at AS createdAt,
  expires_at AS expiresAt, metadata, merchant_id AS merchantId, product_id AS productId,
  (SELECT CASE count(*) WHEN 0 THEN NULL WHEN count(r.event_id) THEN 'refunded' ELSE 'received' END FROM payments p
    LEFT JOIN refunds r ON r.event_id = p.event_id AND r.status = 'succeeded'
    WHERE p.invoice_id = invoices.id AND p.counted = 0) AS latePayment FROM invoices`;

/** Orders and the token amounts locked for them. */
export class Invoices {
  constructor(private readonly store: Store) {}

  create(amount: string, token: string, description: string, expiresInSec: number, quotes?: LockedQuote[],
    merchantId = DEFAULT_MERCHANT, productId: string | null = null, reference?: string) {
    return this.store.transaction(() => this.insert(amount, token, description, expiresInSec, quotes, merchantId, productId, reference));
  }

  private insert(amount: string, token: string, description: string, expiresInSec: number,
    quotes: LockedQuote[] | undefined, merchantId: string, productId: string | null, reference?: string) {
    const now = Date.now();
    const insert = this.store.db.prepare(`INSERT OR IGNORE INTO invoices
      (id, amount, token, description, created_at, expires_at, merchant_id, product_id, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING CAST(id AS TEXT) AS id`);
    for (;;) {
      const id = (randomBytes(8).readBigUInt64BE() >> 1n) || 1n;
      const invoice = insert.get(id, amount, token, description, now, now + expiresInSec * 1000, merchantId, productId,
        JSON.stringify({ reference }));
      if (invoice) {
        if (quotes) this.store.db.prepare("INSERT INTO usd_invoices (invoice_id, quotes) VALUES (?, ?)").run(id, JSON.stringify(quotes));
        return invoice as { id: string };
      }
    }
  }

  get(id: string) {
    return this.store.db.prepare(selectInvoices + " WHERE id = ?").get(id) as InvoiceRow | undefined;
  }

  list(merchantId: string, reference?: string) {
    return this.store.db.prepare(selectInvoices + ` WHERE merchant_id = ? ${reference === undefined ? "" : "AND json_extract(metadata, '$.reference') = ?"}
      ORDER BY created_at DESC, id DESC`).all(...(reference === undefined ? [merchantId] : [merchantId, reference])) as InvoiceRow[];
  }

  usd(id: string) {
    const row = this.store.db.prepare("SELECT quotes, totals FROM usd_invoices WHERE invoice_id = ?")
      .get(id) as { quotes: string; totals: string } | undefined;
    return row && { quotes: JSON.parse(row.quotes) as LockedQuote[], totals: JSON.parse(row.totals) as Record<string, string> };
  }

  expire() {
    this.store.db.prepare(`UPDATE invoices SET status = 'expired' WHERE status IN ('pending', 'partial')
      AND expires_at <= ?`).run(Date.now());
  }
}
