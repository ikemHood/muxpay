import { setTimeout as pause } from "node:timers/promises";
import { rpc } from "@stellar/stellar-sdk";
import { repriceDemoPool } from "../../../scripts/pool";
import { createApi } from "./api";
import type { Config } from "./config";
import { makeConversions } from "./conversions";
import { makeCrossChain } from "./crosschain";
import { DEFAULT_MERCHANT, Store } from "./db";
import type { Database } from "./db";
import { makeRefunds, RefundError } from "./refunds";
import { makeTreasury } from "./treasury";
import { makeLock, makeVaultWorker } from "./vaults";
import { deliverWebhooks, makeWatcher } from "./watcher";
import type { Send } from "./watcher";
import { makeX402 } from "./x402";

/** Background work to repeat, waiting `delay` milliseconds between runs. */
export interface Job { label: string; delay: number; work: () => Promise<void> }

/** Builds the API and its background jobs. The host serves one and repeats the other. */
export function createService(config: Config, database: Database, sendWebhook?: Send) {
  const store = new Store(database, config.vault, Boolean(config.webhook), config.autoConvert);
  const server = new rpc.Server(config.rpcUrl, { allowHttp: config.rpcUrl.startsWith("http://"), timeout: 15_000 });
  const refunds = makeRefunds(server, store, config);
  let operatorBusy = false;
  // Only the built-in vault's refunds are signed with the operator account, which conversions also use.
  const treasury = makeTreasury(server, config, () => operatorBusy || Boolean(store.refunds.pendingFor(config.vault)));
  const x402 = config.facilitator && makeX402(server, store, config, config.facilitator.secret, config.facilitator.maxFeeStroops);
  // Cross-chain delivery and vault creation both spend from the relayer account.
  const relayerLock = makeLock();
  const crossChain = config.relayer && makeCrossChain(server, store, config.relayer, relayerLock);
  const createVaults = config.vaultDeploy && makeVaultWorker(server, store, config, config.relayer!, relayerLock);
  const app = createApi(store, config, async (id, amount, eventId) => {
    if (store.merchants.ofInvoice(id)?.id !== DEFAULT_MERCHANT) return refunds.queue(id, amount, eventId);
    if (operatorBusy) throw new RefundError("An operator transaction is in progress", 409);
    operatorBusy = true;
    try {
      // New conversions stay blocked while the current one finishes.
      for (let i = 0; i < 60 && treasury?.isSubmitting(); i++) await pause(500);
      if (treasury?.isSubmitting()) throw new RefundError("An operator transaction is in progress", 409);
      return await refunds.queue(id, amount, eventId);
    } finally {
      operatorBusy = false;
    }
  }, treasury, x402, crossChain);

  const jobs: Job[] = [];
  const job = (label: string, delay: number, work: () => Promise<void>) => jobs.push({ label, delay, work });
  job("Event watcher", 5000, makeWatcher(server, store, config));
  job("Refund reconciliation", 2000, refunds.processPending);
  if (x402) job("x402 reconciliation", 2000, x402.processPending);
  if (crossChain) job("Cross-chain delivery", 2000, crossChain.processPending);
  if (createVaults) job("Vault creation", 5000, createVaults);
  if (treasury && config.autoConvert?.length) {
    job("Automatic conversion", 2000, makeConversions(server, store, treasury, config.treasury!.settlement));
  }
  const { treasury: swap, operator, demoPair } = config;
  if (treasury && swap && operator && demoPair) {
    job("Demo pool upkeep", 300_000, async () => {
      if (operatorBusy || treasury.isSubmitting() || store.refunds.pendingFor(config.vault)) return;
      operatorBusy = true;
      try {
        await repriceDemoPool(server, operator, { pair: demoPair, settlement: swap.settlement, guard: swap.guard });
      } finally {
        operatorBusy = false;
      }
    });
  }
  job("Webhook delivery", 1000, () => deliverWebhooks(store, config.webhook, sendWebhook));

  return { app, jobs };
}
