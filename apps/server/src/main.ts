import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { rpc } from "@stellar/stellar-sdk";
import { root } from "../../../scripts/env";
import { createApi } from "./api";
import { makeX402 } from "./x402";
import { readConfig } from "./config";
import { Store } from "./db";
import { makeRefunds, RefundError } from "./refunds";
import { makeTreasury } from "./treasury";
import { deliverWebhooks, makeWatcher } from "./watcher";

const config = readConfig();
const store = new Store(new DatabaseSync(config.dbPath), config.vault, Boolean(config.webhook));
const server = new rpc.Server(config.rpcUrl, { allowHttp: config.rpcUrl.startsWith("http://"), timeout: 15_000 });
const refunds = makeRefunds(server, store, config);
let preparingRefund = false;
const treasury = makeTreasury(server, config, () => preparingRefund || Boolean(store.pendingRefund()));
const x402 = process.env.FACILITATOR_SECRET ? makeX402(server, store, config, process.env.FACILITATOR_SECRET,
  Number(process.env.FACILITATOR_MAX_FEE_STROOPS || 3_000_000)) : undefined;
const app = createApi(store, config, async (id, amount) => {
  if (preparingRefund || treasury?.isSubmitting()) throw new RefundError("An operator transaction is in progress", 409);
  preparingRefund = true;
  try {
    return await refunds.queue(id, amount);
  } finally {
    preparingRefund = false;
  }
}, treasury, x402);

if (process.env.NODE_ENV === "production") {
  const dist = resolve(root, "apps/web/dist");
  if (!existsSync(resolve(dist, "index.html"))) throw new Error("Run npm run build before starting production");
  app.get("/assets/*", serveStatic({ root: dist }));
  app.get("/", serveStatic({ path: resolve(dist, "index.html") }));
  app.get("/pay/:id", serveStatic({ path: resolve(dist, "index.html") }));
}

function repeat(label: string, delay: number, work: () => Promise<void>) {
  function tick() {
    return work().catch((error) => console.error(label, error)).finally(() => setTimeout(tick, delay));
  }
  void tick();
}

repeat("Event watcher", 5000, makeWatcher(server, store, config));
repeat("Refund reconciliation", 2000, refunds.processPending);
if (x402) repeat("x402 reconciliation", 2000, x402.processPending);
if (config.webhook) repeat("Webhook delivery", 1000, () => deliverWebhooks(store, config.webhook!));

serve({ fetch: app.fetch, port: config.port, hostname: process.env.HOST || "127.0.0.1" }, (info) => {
  console.log(`MuxPay listening on http://${info.address}:${info.port}`);
});
