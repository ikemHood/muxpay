import type { Context, Hono } from "hono";
import { isTokenAmount } from "@muxpay/sdk/stellar";
import { requireMerchant } from "../auth";
import type { AppEnv } from "../auth";
import { readBody } from "../http";
import { noVault, treasuryFailure, vaultOf } from "./shared";
import type { Services } from "./shared";

/** What a vault holds, what it is worth, and converting it. */
export function treasuryRoutes(app: Hono<AppEnv>, { store, config, treasury }: Services) {
  const merchantOnly = requireMerchant(store, config);

  app.get("/api/guard/:asset", async (c) => {
    if (!treasury) return c.json({ error: "Price guard is disabled" }, 503);
    const { asset } = c.req.param();
    if (!/^[a-zA-Z0-9_]{1,32}$/.test(asset)) return c.json({ error: "Invalid asset key" }, 400);
    try {
      return c.json(await treasury.guardStatus(asset));
    } catch (error) {
      return treasuryFailure(c, error);
    }
  });

  app.get("/api/balances", merchantOnly, async (c) => {
    if (!treasury) return c.json({ error: "Treasury is disabled" }, 503);
    const vault = vaultOf(c.var.merchant);
    if (!vault) return noVault(c);
    try {
      return c.json(await treasury.balances(vault));
    } catch (error) {
      return treasuryFailure(c, error);
    }
  });

  const sweep = async (c: Context<AppEnv>, previewOnly = false) => {
    if (!treasury) return c.json({ error: "Treasury is disabled" }, 503);
    const merchant = c.var.merchant;
    const vault = vaultOf(merchant);
    if (!vault) return noVault(c);
    const body = await readBody(c);
    const route = body?.route ?? "demo";
    if (!body || typeof body.token !== "string" ||
        (body.amount !== undefined && !isTokenAmount(body.amount)) ||
        (route !== "demo" && route !== "soroswap-usdc")) {
      return c.json({ error: "Supply a token, an optional positive amount, and a valid route" }, 400);
    }
    try {
      const started = Date.now();
      const result = await treasury.sweep(vault, body.token, body.amount, route, previewOnly);
      if (result.txHash && body.amount === undefined) store.conversions.skipBefore(merchant.id, body.token, started);
      return c.json(result);
    } catch (error) {
      return treasuryFailure(c, error);
    }
  };
  app.post("/api/sweep", merchantOnly, (c) => sweep(c));
  app.post("/api/sweep/preview", merchantOnly, (c) => sweep(c, true));
}
