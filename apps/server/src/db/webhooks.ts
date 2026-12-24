import { randomUUID } from "node:crypto";
import type { SQLOutputValue } from "node:sqlite";
import type { WebhookEvent } from "@muxpay/sdk/types";
import type { Store } from "../db";
import { DEFAULT_MERCHANT } from "./rows";
import type { Delivery } from "./rows";

/** Each merchant's webhook, and the events waiting to be delivered to it. */
export class Webhooks {
  /** `builtIn` is whether the server environment configures a webhook for the default merchant. */
  constructor(private readonly store: Store, private readonly builtIn: boolean) {}

  /** A merchant's own setting. The default merchant's comes from the server environment instead. */
  target(merchantId: string) {
    return this.store.db.prepare(`SELECT webhook_url AS url, webhook_secret AS secret FROM merchants
      WHERE id = ? AND webhook_url IS NOT NULL`).get(merchantId) as { url: string; secret: string } | undefined;
  }

  set(merchantId: string, url: string, secret: string) {
    this.store.db.prepare("UPDATE merchants SET webhook_url = ?, webhook_secret = ? WHERE id = ?")
      .run(url, secret, merchantId);
  }

  /** Also drops what was waiting, so that a webhook added later does not receive old events. */
  remove(merchantId: string) {
    this.store.transaction(() => {
      this.store.db.prepare("UPDATE merchants SET webhook_url = NULL, webhook_secret = NULL WHERE id = ?").run(merchantId);
      this.store.db.prepare("DELETE FROM webhook_deliveries WHERE merchant_id = ? AND delivered_at IS NULL").run(merchantId);
    });
  }

  enqueue(event: Omit<WebhookEvent, "id">) {
    const { id: merchantId } = this.store.merchants.ofInvoice(event.invoiceId)!;
    if (merchantId === DEFAULT_MERCHANT ? !this.builtIn : !this.target(merchantId)) return;
    const id = randomUUID();
    this.store.db.prepare("INSERT INTO webhook_deliveries (id, merchant_id, body, next_attempt_at) VALUES (?, ?, ?, ?)")
      .run(id, merchantId, JSON.stringify({ id, ...event }), Date.now());
  }

  /** A few per merchant, so that one slow endpoint cannot hold back everyone else's events. */
  due() {
    return this.store.db.prepare(`SELECT id, merchantId, body, attempts FROM (
        SELECT id, merchant_id AS merchantId, body, attempts, next_attempt_at,
          row_number() OVER (PARTITION BY merchant_id ORDER BY rowid) AS place
        FROM webhook_deliveries WHERE delivered_at IS NULL AND failed_at IS NULL AND next_attempt_at <= ?
      ) WHERE place <= 5 ORDER BY place, next_attempt_at LIMIT 25`)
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
