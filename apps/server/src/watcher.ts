import { Address, nativeToScVal, rpc } from "@stellar/stellar-sdk";
import { decodeTransferEvent, signWebhook } from "@muxpay/sdk";
import { CCTP_FORWARDER } from "@muxpay/sdk/cctp";
import { USDC } from "@muxpay/sdk/stellar";
import { deliveredInvoice } from "./crosschain";
import type { Config } from "./config";
import { cursorLedger } from "./db/cursors";
import { DEFAULT_MERCHANT } from "./db";
import type { Store } from "./db";
import { checkWebhookUrl } from "./webhook-target";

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

    const read = () => token
      ? server.getEvents({ cursor: token, filters, limit })
      : server.getEvents({ startLedger: startLedger!, filters, limit });
    /** RPC keeps only recent history. A server that was away longer than that would otherwise fail forever. */
    async function skipToOldest(error: unknown) {
      if (!String((error as { message?: unknown } | null)?.message).includes("must be within the ledger range")) {
        throw error;
      }
      const { oldestLedger } = await server.getHealth();
      const from = token ? cursorLedger(token) : startLedger!;
      if (from >= oldestLedger) throw error;
      console.warn(`Event watcher: batch ${batch} fell behind the RPC history. Ledgers ${from} to ` +
        `${oldestLedger - 1} were not read, so check for payments made then. Restarting at ${oldestLedger}.`);
      token = undefined;
      startLedger = oldestLedger;
      return read();
    }

    for (let page = 0; page < 10; page++) {
      const response = await read().catch(skipToOldest);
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

/** Makes one delivery attempt, and throws unless the receiver answers with success. Never follows redirects. */
export type Send = (url: string, body: string, headers: Record<string, string>) => Promise<void>;

export const sendWithFetch: Send = async (url, body, headers) => {
  const response = await fetch(url, {
    method: "POST", body, headers, redirect: "manual", signal: AbortSignal.timeout(5000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
};

/**
 * Delivers to each merchant at once, so a slow receiver only delays its own events. `builtIn` is the default
 * merchant's webhook, set by whoever runs the server. `send` is used for the addresses merchants choose.
 */
export async function deliverWebhooks(store: Store, builtIn: Config["webhook"], send: Send = sendWithFetch) {
  const queues = new Map<string, ReturnType<Store["webhooks"]["due"]>>();
  for (const delivery of store.webhooks.due()) {
    queues.set(delivery.merchantId, [...queues.get(delivery.merchantId) ?? [], delivery]);
  }
  await Promise.all([...queues].map(async ([merchantId, deliveries]) => {
    for (const delivery of deliveries) {
      const own = merchantId !== DEFAULT_MERCHANT;
      // Read each time, because the merchant may have just changed or removed it.
      const target = own ? store.webhooks.target(merchantId) : builtIn;
      if (!target) return;
      try {
        if (own) await checkWebhookUrl(target.url);
        await (own ? send : sendWithFetch)(target.url, delivery.body, {
          "Content-Type": "application/json",
          "MuxPay-Signature": signWebhook(target.secret, delivery.body),
        });
        store.webhooks.finish(delivery);
      } catch (error) {
        store.webhooks.finish(delivery, String(error));
        // A receiver that is down or hanging would cost another timeout for each event.
        return;
      }
    }
  }));
}
