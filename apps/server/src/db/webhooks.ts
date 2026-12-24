import { randomUUID } from "node:crypto";
import type { SQLOutputValue } from "node:sqlite";
import type { WebhookEvent } from "@muxpay/sdk/types";
import type { Store } from "../db";
import { DEFAULT_MERCHANT } from "./rows";
import type { Delivery } from "./rows";

/** Events waiting to be delivered to the default merchant's webhook. */
export class Webhooks {
  constructor(private readonly store: Store, private readonly enabled: boolean) {}

  enqueue(event: Omit<WebhookEvent, "id">) {
    // The one configured webhook belongs to the default merchant. Other merchants' payments must not reach it.
    if (!this.enabled || this.store.merchants.ofInvoice(event.invoiceId)!.id !== DEFAULT_MERCHANT) return;
    const id = randomUUID();
    this.store.db.prepare("INSERT INTO webhook_deliveries (id, body, next_attempt_at) VALUES (?, ?, ?)")
      .run(id, JSON.stringify({ id, ...event }), Date.now());
  }

  due() {
    return this.store.db.prepare(`SELECT id, body, attempts FROM webhook_deliveries
      WHERE delivered_at IS NULL AND failed_at IS NULL AND next_attempt_at <= ? ORDER BY rowid LIMIT 25`)
      .all(Date.now()) as (Record<string, SQLOutputValue> & Delivery)[];
  }

  finish(delivery: Delivery, error?: string) {
    const attempts = delivery.attempts + 1;
    const now = Date.now();
    const next = now + Math.min(300_000, 5000 * 2 ** (attempts - 1));
    this.store.db.prepare(`UPDATE webhook_deliveries SET attempts = ?, next_attempt_at = ?, delivered_at = ?,
      failed_at = ?, last_error = ? WHERE id = ?`)
      .run(attempts, next, error ? null : now, error && attempts >= 8 ? now : null, error ?? null, delivery.id);
  }
}
