import { createHash, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { Config } from "./config";
import { DEFAULT_MERCHANT } from "./db";
import type { MerchantRow, Store } from "./db";
import { sameOrigin } from "./http";

export type AppEnv = { Variables: { merchant: MerchantRow } };

export const SESSION_COOKIE = "muxpay_session";

export const sha256 = (value: string) => createHash("sha256").update(value).digest();
/** Sessions and API keys are stored only as hashes. */
export const hashed = (secret: string) => sha256(secret).toString("hex");

/** Accepts an API key or a session cookie. Cookie writes must also come from our own pages. */
export function requireMerchant(store: Store, config: Config): MiddlewareHandler<AppEnv> {
  const builtIn = sha256(`Bearer ${config.apiKey}`);
  return async (c, next) => {
    const header = c.req.header("Authorization");
    let merchant: MerchantRow | undefined;
    if (header !== undefined) {
      if (timingSafeEqual(builtIn, sha256(header))) merchant = store.merchants.get(DEFAULT_MERCHANT);
      else if (header.startsWith("Bearer mux_")) merchant = store.merchants.byKey(hashed(header.slice(7)));
      if (!merchant) return c.json({ error: "Invalid bearer API key" }, 401);
    } else {
      const session = getCookie(c, SESSION_COOKIE);
      merchant = session ? store.sessions.merchant(hashed(session)) : undefined;
      if (!merchant) return c.json({ error: "Sign in to continue" }, 401);
      if (c.req.method !== "GET" && c.req.method !== "HEAD" && !sameOrigin(c, config)) {
        return c.json({ error: "Cross-origin request refused" }, 403);
      }
    }
    c.set("merchant", merchant);
    await next();
  };
}
