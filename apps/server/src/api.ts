import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Health } from "@muxpay/sdk/types";
import type { AppEnv } from "./auth";
import type { Config } from "./config";
import type { Store } from "./db";
import { accountRoutes } from "./routes/account";
import { invoiceRoutes } from "./routes/invoices";
import { productRoutes } from "./routes/products";
import type { Services } from "./routes/shared";
import { treasuryRoutes } from "./routes/treasury";
import { webhookRoutes } from "./routes/webhook";

export function createApi(
  store: Store,
  config: Config,
  queueRefund: Services["queueRefund"],
  treasury?: Services["treasury"],
  x402?: Services["x402"],
  crossChain?: Services["crossChain"],
) {
  const app = new Hono<AppEnv>();
  const services: Services = { store, config, queueRefund, treasury, x402, crossChain };

  app.use("*", async (c, next) => {
    await next();
    // Only the embedded checkout may be framed, so nobody can clickjack the dashboard.
    if (!c.req.path.startsWith("/embed/")) c.res.headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  });
  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.use("/api/*", bodyLimit({ maxSize: 64_000, onError: (c) => c.json({ error: "Request is too large" }, 413) }));

  app.get("/api/health", (c) => c.json({
    status: "ok", network: "testnet", vault: config.vault, rpcUrl: config.rpcUrl,
    acceptedTokens: config.acceptedTokens, refundsEnabled: Boolean(config.operator),
    treasuryEnabled: Boolean(treasury), settlement: config.treasury?.settlement,
    autoConvert: Boolean(treasury && config.autoConvert?.length), crossChainEnabled: Boolean(crossChain),
  } satisfies Health));

  accountRoutes(app, store, config);
  invoiceRoutes(app, services);
  treasuryRoutes(app, services);
  productRoutes(app, services);
  webhookRoutes(app, store, config);
  return app;
}
