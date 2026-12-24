import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { serve } from "@hono/node-server";
import { rpc } from "@stellar/stellar-sdk";
import { root } from "../../../scripts/env";
import { createApi } from "./api";
import { makeX402 } from "./x402";
import { readConfig } from "./config";
import { makeConversions } from "./conversions";
import { makeCrossChain } from "./crosschain";
import { DEFAULT_MERCHANT, Store } from "./db";
import { servePages } from "./pages";
import { makeRefunds, RefundError } from "./refunds";
import { makeTreasury } from "./treasury";
import { makeLock, makeVaultWorker } from "./vaults";
import { deliverWebhooks, makeWatcher } from "./watcher";

const config = readConfig();
const store = new Store(new DatabaseSync(config.dbPath), config.vault, Boolean(config.webhook), config.autoConvert);
const server = new rpc.Server(config.rpcUrl, { allowHttp: config.rpcUrl.startsWith("http://"), timeout: 15_000 });
const refunds = makeRefunds(server, store, config);
let preparingRefund = false;
// Only the built-in vault's refunds are signed with the operator account, which conversions also use.
const treasury = makeTreasury(server, config, () => preparingRefund || Boolean(store.pendingRefund(config.vault)));
const x402 = process.env.FACILITATOR_SECRET ? makeX402(server, store, config, process.env.FACILITATOR_SECRET,
  Number(process.env.FACILITATOR_MAX_FEE_STROOPS || 3_000_000)) : undefined;
// Cross-chain delivery and vault creation both spend from the relayer account.
const relayerLock = makeLock();
const crossChain = config.relayer && makeCrossChain(server, store, config.relayer, relayerLock);
const createVaults = config.vaultDeploy && makeVaultWorker(server, store, config, config.relayer!, relayerLock);
const app = createApi(store, config, async (id, amount) => {
  if (store.invoiceMerchant(id)?.id !== DEFAULT_MERCHANT) return refunds.queue(id, amount);
  if (preparingRefund) throw new RefundError("An operator transaction is in progress", 409);
  preparingRefund = true;
  try {
    // New conversions stay blocked while the current one finishes.
    for (let i = 0; i < 60 && treasury?.isSubmitting(); i++) await pause(500);
    if (treasury?.isSubmitting()) throw new RefundError("An operator transaction is in progress", 409);
    return await refunds.queue(id, amount);
  } finally {
    preparingRefund = false;
  }
}, treasury, x402, crossChain);

if (process.env.NODE_ENV === "production") {
  const dist = resolve(root, "apps/web/dist");
  if (!existsSync(resolve(dist, "index.html"))) throw new Error("Run npm run build before starting production");
  servePages(app, dist);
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
if (crossChain) repeat("Cross-chain delivery", 2000, crossChain.processPending);
if (createVaults) repeat("Vault creation", 5000, createVaults);
if (treasury && config.autoConvert?.length) {
  repeat("Automatic conversion", 2000, makeConversions(server, store, treasury, config.treasury!.settlement));
}
if (config.webhook) repeat("Webhook delivery", 1000, () => deliverWebhooks(store, config.webhook!));

serve({ fetch: app.fetch, port: config.port, hostname: process.env.HOST || "127.0.0.1" }, (info) => {
  console.log(`MuxPay listening on http://${info.address}:${info.port}`);
});
