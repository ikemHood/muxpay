import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AuthChallenge, Merchant } from "@muxpay/sdk/types";
import type { Config } from "./config";
import { DEFAULT_MERCHANT } from "./db";
import type { MerchantRow, Store } from "./db";

export type AppEnv = { Variables: { merchant: MerchantRow } };

const COOKIE = "muxpay_session";
const SESSION_MS = 7 * 86_400_000;
const CHALLENGE_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
// Each vault costs the server a deployment, so there is a limit for everyone together as well.
const VAULTS_PER_HOUR = 100;
const VAULTS_PER_CLIENT = 5;

const sha256 = (value: string) => createHash("sha256").update(value).digest();
const hashed = (secret: string) => sha256(secret).toString("hex");

/** Fixed window, held in memory: a limit per client address and one for everyone together. Counts the request if allowed. */
function makeLimiter(config: Config, perClient: number, total: number, windowMs: number) {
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
function sameOrigin(c: Context, config: Config) {
  const origin = c.req.header("Origin");
  return Boolean(origin && URL.canParse(origin) &&
    new URL(origin).host === (config.publicUrl ? new URL(config.publicUrl).host : c.req.header("Host") ?? new URL(c.req.url).host));
}

/** Accepts an API key or a session cookie. Cookie writes must also come from our own pages. */
export function requireMerchant(store: Store, config: Config): MiddlewareHandler<AppEnv> {
  const builtIn = sha256(`Bearer ${config.apiKey}`);
  return async (c, next) => {
    const header = c.req.header("Authorization");
    let merchant: MerchantRow | undefined;
    if (header !== undefined) {
      if (timingSafeEqual(builtIn, sha256(header))) merchant = store.merchant(DEFAULT_MERCHANT);
      else if (header.startsWith("Bearer mux_")) merchant = store.merchantByKey(hashed(header.slice(7)));
      if (!merchant) return c.json({ error: "Invalid bearer API key" }, 401);
    } else {
      const session = getCookie(c, COOKIE);
      merchant = session ? store.sessionMerchant(hashed(session)) : undefined;
      if (!merchant) return c.json({ error: "Sign in to continue" }, 401);
      if (c.req.method !== "GET" && c.req.method !== "HEAD" && !sameOrigin(c, config)) {
        return c.json({ error: "Cross-origin request refused" }, 403);
      }
    }
    c.set("merchant", merchant);
    await next();
  };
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

export function accountRoutes(app: Hono<AppEnv>, store: Store, config: Config) {
  const merchantOnly = requireMerchant(store, config);
  const limit = rateLimit(config, 20, 300);
  const allowVault = makeLimiter(config, VAULTS_PER_CLIENT, Infinity, HOUR_MS);
  // A sign-in from another site would put the visitor into someone else's account.
  const ownPagesOnly: MiddlewareHandler = async (c, next) => {
    if (c.req.header("Origin") !== undefined && !sameOrigin(c, config)) {
      return c.json({ error: "Cross-origin request refused" }, 403);
    }
    await next();
  };
  const serialize = (row: MerchantRow): Merchant => ({
    id: row.id,
    address: row.address ?? config.operator?.publicKey() ?? "",
    name: row.name,
    vaultStatus: row.vaultStatus,
    ...(row.vault && { vault: row.vault }),
    hasApiKey: row.id === DEFAULT_MERCHANT || Boolean(row.apiKeyHash),
    createdAt: row.createdAt,
  });

  app.get("/api/auth/challenge", limit, (c) => {
    const address = c.req.query("address") ?? "";
    if (!StrKey.isValidEd25519PublicKey(address)) return c.json({ error: "Supply a Stellar account address" }, 400);
    const nonce = randomBytes(24).toString("hex");
    const { host } = new URL(publicOrigin(c, config));
    const message = `Sign in to MuxPay at ${host}\nAccount: ${address}\nNonce: ${nonce}`;
    store.createChallenge(nonce, address, message, Date.now() + CHALLENGE_MS);
    return c.json({ nonce, message } satisfies AuthChallenge);
  });

  app.post("/api/auth/verify", limit, ownPagesOnly, async (c) => {
    const body = await readBody(c);
    if (typeof body?.nonce !== "string" || typeof body.signature !== "string") {
      return c.json({ error: "Supply a nonce and a signature" }, 400);
    }
    const challenge = store.takeChallenge(body.nonce);
    if (!challenge) return c.json({ error: "Sign-in request expired. Try again" }, 401);
    // SEP-53 message signing.
    const signature = Buffer.from(body.signature, "base64");
    if (signature.length !== 64 || !Keypair.fromPublicKey(challenge.address)
      .verify(sha256(`Stellar Signed Message:\n${challenge.message}`), signature)) {
      return c.json({ error: "Signature does not match this account" }, 401);
    }
    const merchant = store.signIn(challenge.address);
    const session = randomBytes(32).toString("base64url");
    store.createSession(hashed(session), merchant.id, Date.now() + SESSION_MS);
    const https = c.req.header("Origin")?.startsWith("https:") || new URL(c.req.url).protocol === "https:" ||
      (config.trustProxy && c.req.header("x-forwarded-proto") === "https");
    setCookie(c, COOKIE, session, {
      httpOnly: true, sameSite: "Lax", path: "/", secure: Boolean(https), maxAge: SESSION_MS / 1000,
    });
    return c.json(serialize(merchant));
  });

  app.post("/api/auth/logout", ownPagesOnly, (c) => {
    const session = getCookie(c, COOKIE);
    if (session) store.deleteSession(hashed(session));
    deleteCookie(c, COOKIE, { path: "/" });
    return c.body(null, 204);
  });

  app.get("/api/me", merchantOnly, (c) => c.json(serialize(c.var.merchant)));

  app.post("/api/me", merchantOnly, async (c) => {
    const body = await readBody(c);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 80) return c.json({ error: "Enter a business name of up to 80 characters" }, 400);
    const { id, vaultStatus } = c.var.merchant;
    if (vaultStatus === "none" || vaultStatus === "failed") {
      if (!config.vaultDeploy) return c.json({ error: "Vault creation is not configured on this server" }, 503);
      if (!allowVault(c) || !store.requestVault(id, VAULTS_PER_HOUR)) {
        return c.json({ error: "Too many new vaults in the last hour. Try again later" }, 429);
      }
    }
    store.renameMerchant(id, name);
    return c.json(serialize(store.merchant(id)!));
  });

  app.post("/api/me/api-key", merchantOnly, (c) => {
    const { id } = c.var.merchant;
    if (id === DEFAULT_MERCHANT) return c.json({ error: "This account uses API_KEY from the server environment" }, 400);
    const apiKey = `mux_${randomBytes(32).toString("hex")}`;
    store.setApiKey(id, hashed(apiKey));
    return c.json({ apiKey });
  });
}
