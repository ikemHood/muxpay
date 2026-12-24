import type { IncomingMessage } from "node:http";
import type { Context, MiddlewareHandler } from "hono";
import type { Config } from "./config";

/** Fixed window, held in memory: a limit per client address and one for everyone together. Counts the request if allowed. */
export function makeLimiter(config: Config, perClient: number, total: number, windowMs: number) {
  const counts = new Map<string, number>();
  let count = 0;
  let resetsAt = 0;
  return (c: Context) => {
    if (Date.now() >= resetsAt) {
      counts.clear();
      count = 0;
      resetsAt = Date.now() + windowMs;
    }
    // Only the entry added by the trusted proxy, the last one, cannot be forged by the client.
    const forwarded = config.trustProxy
      ? c.req.header(config.clientIpHeader ?? "x-forwarded-for")?.split(",").at(-1)?.trim() : undefined;
    const client = forwarded || (c.env as { incoming?: IncomingMessage } | undefined)?.incoming?.socket.remoteAddress || "local";
    const used = counts.get(client) ?? 0;
    if (used >= perClient || count >= total) return false;
    counts.set(client, used + 1);
    count++;
    return true;
  };
}

export function rateLimit(config: Config, perClient: number, total: number): MiddlewareHandler {
  const allow = makeLimiter(config, perClient, total, 60_000);
  return async (c, next) => {
    if (!allow(c)) return c.json({ error: "Too many requests. Try again in a minute" }, 429);
    await next();
  };
}

/** The origin visitors see. Without PUBLIC_URL, proxies must pass Host through. */
export function publicOrigin(c: Context, config: Config) {
  return config.publicUrl ?? new URL(c.req.url).origin;
}

/** The Origin header must name the host this request was sent to. */
export function sameOrigin(c: Context, config: Config) {
  const origin = c.req.header("Origin");
  return Boolean(origin && URL.canParse(origin) &&
    new URL(origin).host === (config.publicUrl ? new URL(config.publicUrl).host : c.req.header("Host") ?? new URL(c.req.url).host));
}

export async function readBody(c: Context, optional = false): Promise<Record<string, unknown> | null> {
  try {
    const text = await c.req.text();
    if (!text && optional) return {};
    const body: unknown = JSON.parse(text);
    return body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
