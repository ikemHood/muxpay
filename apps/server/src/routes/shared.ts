import type { Context } from "hono";
import { XLM } from "@muxpay/sdk/stellar";
import type { Refund } from "@muxpay/sdk/types";
import type { Config } from "../config";
import type { makeCrossChain } from "../crosschain";
import type { MerchantRow, Store } from "../db";
import { TreasuryError } from "../treasury";
import type { makeTreasury } from "../treasury";
import type { makeX402 } from "../x402";

/** What the routes need. The optional parts are off when the server is not configured for them. */
export interface Services {
  store: Store;
  config: Config;
  queueRefund: (id: string, requested?: string, eventId?: string) => Promise<Refund>;
  treasury?: ReturnType<typeof makeTreasury>;
  x402?: ReturnType<typeof makeX402>;
  crossChain?: Pick<ReturnType<typeof makeCrossChain>, "register">;
}

/** A merchant's order number: undefined when absent, null when invalid. */
export function readReference(value: unknown) {
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "string" && value.length <= 200 ? value : null;
}
export const badReference = "Reference must be text of up to 200 characters";

export const vaultOf = (merchant: MerchantRow) => merchant.vaultStatus === "ready" ? merchant.vault : null;
export const noVault = (c: Context) => c.json({ error: "Your vault is not ready yet" }, 409);

export const defaultToken = ({ acceptedTokens }: Config) => acceptedTokens.includes(XLM) ? XLM : acceptedTokens[0];

export function lockQuotes({ treasury }: Services, amountUsd: string) {
  if (!treasury) throw new TreasuryError("USD invoices are disabled", 503);
  return treasury.lockQuotes(amountUsd);
}

export function treasuryFailure(c: Context, error: unknown) {
  if (error instanceof TreasuryError) return c.json({ error: error.message }, error.status);
  console.error("Treasury request failed", error);
  return c.json({ error: "Treasury request failed" }, 502);
}
