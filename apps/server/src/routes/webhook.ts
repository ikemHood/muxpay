import { randomBytes } from "node:crypto";
import type { Hono, MiddlewareHandler } from "hono";
import { requireMerchant } from "../auth";
import type { AppEnv } from "../auth";
import type { Config } from "../config";
import { DEFAULT_MERCHANT } from "../db";
import type { Store } from "../db";
import { rateLimit, readBody } from "../http";
import { checkWebhookUrl, TargetError } from "../webhook-target";

const newSecret = () => `whsec_${randomBytes(32).toString("hex")}`;

/** The signed-in merchant's own webhook. The secret is returned only when it is issued. */
export function webhookRoutes(app: Hono<AppEnv>, store: Store, config: Config) {
  const merchantOnly = requireMerchant(store, config);
  // Saving looks the host up in DNS, so it is limited more tightly than reading.
  const limit = rateLimit(config, 10, 100);
  const ownSetting: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (c.var.merchant.id === DEFAULT_MERCHANT) {
      return c.json({ error: "This account uses WEBHOOK_URL and WEBHOOK_SECRET from the server environment" }, 400);
    }
    await next();
  };

  app.get("/api/me/webhook", merchantOnly, ownSetting, (c) =>
    c.json({ url: store.webhooks.target(c.var.merchant.id)?.url ?? null }));

  app.post("/api/me/webhook", limit, merchantOnly, ownSetting, async (c) => {
    const body = await readBody(c);
    if (typeof body?.url !== "string") return c.json({ error: "Supply a webhook URL" }, 400);
    let url: string;
    try {
      url = await checkWebhookUrl(body.url.trim());
    } catch (error) {
      if (error instanceof TargetError) return c.json({ error: error.message }, 400);
      throw error;
    }
    const { id } = c.var.merchant;
    const current = store.webhooks.target(id);
    const secret = current?.secret ?? newSecret();
    store.webhooks.set(id, url, secret);
    return c.json({ url, ...(!current && { secret }) });
  });

  app.post("/api/me/webhook/secret", limit, merchantOnly, ownSetting, (c) => {
    const { id } = c.var.merchant;
    const url = store.webhooks.target(id)?.url;
    if (!url) return c.json({ error: "Set a webhook URL first" }, 404);
    const secret = newSecret();
    store.webhooks.set(id, url, secret);
    return c.json({ url, secret });
  });

  app.delete("/api/me/webhook", limit, merchantOnly, ownSetting, (c) => {
    store.webhooks.remove(c.var.merchant.id);
    return c.body(null, 204);
  });
}
