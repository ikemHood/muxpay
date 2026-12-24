import { Address, nativeToScVal, rpc } from "@stellar/stellar-sdk";
import { decodeTransferEvent, signWebhook } from "@muxpay/sdk";
import { CCTP_FORWARDER } from "@muxpay/sdk/cctp";
import { USDC } from "@muxpay/sdk/stellar";
import { deliveredInvoice } from "./crosschain";
import type { Config } from "./config";
import type { Store } from "./db";

export function makeWatcher(server: rpc.Server, store: Store, config: Config) {
  const transfer = nativeToScVal("transfer", { type: "symbol" }).toXDR("base64");
  const limit = 200;

  async function poll(batch: number, vaults: string[]) {
    const topics = vaults.map((vault) => [transfer, "*", new Address(vault).toScVal().toXDR("base64"), "*"]);
    const filters: rpc.Api.EventFilter[] = [];
    for (let i = 0; i < config.acceptedTokens.length; i += 5) {
      filters.push({ type: "contract", contractIds: config.acceptedTokens.slice(i, i + 5), topics });
    }
    const saved = store.cursors.get(batch);
    let token = saved?.token ?? undefined;
    let startLedger: number | undefined;
    if (!token) {
      const health = await server.getHealth();
      startLedger = saved ? Math.max(saved.ledger, health.oldestLedger)
        : config.startLedger ?? Math.max(health.oldestLedger, health.latestLedger - 100);
      if (startLedger > health.latestLedger) return;
    }

    for (let page = 0; page < 10; page++) {
      const response = token
        ? await server.getEvents({ cursor: token, filters, limit })
        : await server.getEvents({ startLedger: startLedger!, filters, limit });
      const next = {
        ledger: response.events.at(-1)?.ledger ?? response.latestLedger,
        token: response.cursor,
      };
      const payments: { event: rpc.Api.EventResponse; payment: ReturnType<typeof decodeTransferEvent> }[] = [];
      for (const event of response.events) {
        const payment = decodeTransferEvent(event);
        if (payment?.from === CCTP_FORWARDER && vaults.includes(payment.to) && payment.token === USDC &&
            payment.toMuxedId === undefined) {
          // A failed lookup throws, so the cursor stays put and the next poll tries again.
          payment.toMuxedId = await deliveredInvoice(server, payment.to, payment);
        }
        payments.push({ event, payment });
      }
      store.transaction(() => {
        for (const { event, payment } of payments) {
          if (payment && vaults.includes(payment.to) && config.acceptedTokens.includes(payment.token)) {
            store.payments.record(payment, event.id, event.ledgerClosedAt);
          }
        }
        if (next.token) store.cursors.save(next, batch, vaults.length);
      });
      if (response.events.length < limit || !next.token || next.token === token) break;
      token = next.token;
    }
  }

  return async () => {
    store.invoices.expire();
    let failure: unknown;
    // One batch failing must not stop payments to the others.
    for (const { batch, vaults } of store.cursors.batches()) await poll(batch, vaults).catch((error) => { failure = error; });
    if (failure) throw failure;
  };
}

export async function deliverWebhooks(store: Store, webhook: NonNullable<Config["webhook"]>) {
  for (const delivery of store.webhooks.due()) {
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
      store.webhooks.finish(delivery);
    } catch (error) {
      store.webhooks.finish(delivery, String(error));
    }
  }
}
