import { Address, nativeToScVal, rpc } from "@stellar/stellar-sdk";
import { decodeTransferEvent, signWebhook } from "@muxpay/sdk";
import type { Config } from "./config";
import type { Store } from "./db";

export function makeWatcher(server: rpc.Server, store: Store, config: Config) {
  const destination = new Address(config.vault).toScVal().toXDR("base64");
  const transfer = nativeToScVal("transfer", { type: "symbol" }).toXDR("base64");
  const filters: rpc.Api.EventFilter[] = [];
  for (let i = 0; i < config.acceptedTokens.length; i += 5) {
    filters.push({
      type: "contract", contractIds: config.acceptedTokens.slice(i, i + 5),
      topics: [[transfer, "*", destination, "*"]],
    });
  }
  const limit = 200;

  return async () => {
    store.expire();
    let cursor = store.cursor();
    let startLedger: number | undefined;
    if (!cursor) {
      const health = await server.getHealth();
      startLedger = config.startLedger ?? Math.max(health.oldestLedger, health.latestLedger - 100);
      if (startLedger > health.latestLedger) return;
    }

    for (let page = 0; page < 10; page++) {
      const response = cursor
        ? await server.getEvents({ cursor: cursor.token, filters, limit })
        : await server.getEvents({ startLedger: startLedger!, filters, limit });
      const next = {
        ledger: response.events.at(-1)?.ledger ?? response.latestLedger,
        token: response.cursor,
      };
      store.transaction(() => {
        for (const event of response.events) {
          const payment = decodeTransferEvent(event);
          if (payment?.to === config.vault && config.acceptedTokens.includes(payment.token)) {
            store.recordPayment(payment, event.id, event.ledgerClosedAt);
          }
        }
        if (next.token) store.saveCursor(next);
      });
      if (response.events.length < limit || !next.token || next.token === cursor?.token) break;
      cursor = next;
    }
  };
}

export async function deliverWebhooks(store: Store, webhook: NonNullable<Config["webhook"]>) {
  for (const delivery of store.deliveries()) {
    try {
      const response = await fetch(webhook.url, {
        method: "POST", body: delivery.body,
        headers: {
          "Content-Type": "application/json",
          "MuxPay-Signature": signWebhook(webhook.secret, delivery.body),
        },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      store.finishDelivery(delivery);
    } catch (error) {
      store.finishDelivery(delivery, String(error));
    }
  }
}
