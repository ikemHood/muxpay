import type { SQLOutputValue } from "node:sqlite";
import type { Conversion } from "@muxpay/sdk/types";
import type { Store } from "../db";
import { dropNulls } from "./rows";
import type { ConversionRow } from "./rows";

/** The queue of volatile payments waiting to become dollars. */
export class Conversions {
  constructor(private readonly store: Store) {}

  list(id: string): Conversion[] {
    return (this.store.db.prepare(`SELECT payment_tx AS paymentTxHash, token, amount, status, reason, tx_hash AS txHash,
      amount_out AS amountOut, output_token AS outputToken FROM conversions WHERE invoice_id = ? ORDER BY rowid`)
      .all(id) as (Record<string, SQLOutputValue> & Conversion)[]).map(dropNulls);
  }

  next() {
    // An already signed conversion must be settled before another one uses the operator account.
    return this.store.db.prepare(`SELECT c.event_id AS eventId, m.vault, c.token, c.amount, c.attempts, c.tx_hash AS txHash,
      c.expires_at AS expiresAt FROM conversions c JOIN invoices i ON i.id = c.invoice_id JOIN merchants m ON m.id = i.merchant_id
      WHERE c.status = 'pending' AND (c.tx_hash IS NOT NULL OR (c.next_attempt_at <= ? AND NOT EXISTS
        (SELECT 1 FROM refunds r WHERE r.event_id = c.event_id AND r.status = 'pending')))
      ORDER BY c.tx_hash IS NULL, c.next_attempt_at, c.rowid LIMIT 1`).get(Date.now()) as ConversionRow | undefined;
  }

  /** Units of this token that later payments to the same vault are still waiting to convert. */
  laterDeposits(row: ConversionRow) {
    return this.store.db.prepare(`SELECT c.amount FROM conversions c JOIN invoices i ON i.id = c.invoice_id
      JOIN merchants m ON m.id = i.merchant_id WHERE c.status = 'pending' AND m.vault = ? AND c.token = ?
      AND c.rowid > (SELECT rowid FROM conversions WHERE event_id = ?) AND NOT EXISTS
        (SELECT 1 FROM refunds r WHERE r.event_id = c.event_id AND r.status = 'pending')`)
      .all(row.vault, row.token, row.eventId).reduce((sum, { amount }) => sum + BigInt(amount as string), 0n);
  }

  sign(eventId: string, txHash: string, expiresAt: number) {
    // A refund may have been prepared while this was being signed. Only one of them may spend the payment.
    const signed = this.store.db.prepare(`UPDATE conversions SET tx_hash = ?, expires_at = ? WHERE event_id = ? AND NOT EXISTS
      (SELECT 1 FROM refunds r WHERE r.event_id = conversions.event_id AND r.status != 'failed')`).run(txHash, expiresAt, eventId);
    if (signed.changes === 0) throw new Error("This payment is being refunded");
  }

  finish(eventId: string, amountOut: string, outputToken: string) {
    this.store.db.prepare(`UPDATE conversions SET status = 'succeeded', reason = NULL, amount_out = ?, output_token = ?
      WHERE event_id = ?`).run(amountOut, outputToken, eventId);
  }

  retry(row: ConversionRow, reason: string) {
    const delay = Math.min(600_000, 30_000 * 2 ** Math.min(row.attempts, 5));
    this.store.db.prepare(`UPDATE conversions SET tx_hash = NULL, expires_at = NULL, reason = ?, attempts = attempts + 1,
      next_attempt_at = ? WHERE event_id = ?`).run(reason, Date.now() + delay, row.eventId);
  }

  skip(eventId: string, reason: string) {
    this.store.db.prepare("UPDATE conversions SET status = 'skipped', reason = ? WHERE event_id = ?").run(reason, eventId);
  }

  /** A manual sweep of the whole balance already converted these payments. */
  skipBefore(merchantId: string, token: string, time: number) {
    this.store.db.prepare(`UPDATE conversions SET status = 'skipped', reason = 'ConvertedManually'
      WHERE status = 'pending' AND tx_hash IS NULL AND token = ? AND created_at < ?
      AND invoice_id IN (SELECT id FROM invoices WHERE merchant_id = ?)`).run(token, time, merchantId);
  }
}
