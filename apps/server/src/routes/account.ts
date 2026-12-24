import { randomBytes } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { Hono, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AuthChallenge, Merchant } from "@muxpay/sdk/types";
import { hashed, requireMerchant, SESSION_COOKIE, sha256 } from "../auth";
import type { AppEnv } from "../auth";
import type { Config } from "../config";
import { DEFAULT_MERCHANT } from "../db";
import type { MerchantRow, Store } from "../db";
import { makeLimiter, publicOrigin, rateLimit, readBody, sameOrigin } from "../http";

const SESSION_MS = 7 * 86_400_000;
const CHALLENGE_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
// Each vault costs the server a deployment, so there is a limit for everyone together as well.
const VAULTS_PER_HOUR = 100;
const VAULTS_PER_CLIENT = 5;

/** Sign-in, and the merchant's own account. */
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
    store.sessions.createChallenge(nonce, address, message, Date.now() + CHALLENGE_MS);
    return c.json({ nonce, message } satisfies AuthChallenge);
  });

  app.post("/api/auth/verify", limit, ownPagesOnly, async (c) => {
    const body = await readBody(c);
    if (typeof body?.nonce !== "string" || typeof body.signature !== "string") {
      return c.json({ error: "Supply a nonce and a signature" }, 400);
    }
    const challenge = store.sessions.takeChallenge(body.nonce);
    if (!challenge) return c.json({ error: "Sign-in request expired. Try again" }, 401);
    // SEP-53 message signing.
    const signature = Buffer.from(body.signature, "base64");
    if (signature.length !== 64 || !Keypair.fromPublicKey(challenge.address)
      .verify(sha256(`Stellar Signed Message:\n${challenge.message}`), signature)) {
      return c.json({ error: "Signature does not match this account" }, 401);
    }
    const merchant = store.sessions.signIn(challenge.address);
    const session = randomBytes(32).toString("base64url");
    store.sessions.create(hashed(session), merchant.id, Date.now() + SESSION_MS);
    const https = c.req.header("Origin")?.startsWith("https:") || new URL(c.req.url).protocol === "https:" ||
      (config.trustProxy && c.req.header("x-forwarded-proto") === "https");
    setCookie(c, SESSION_COOKIE, session, {
      httpOnly: true, sameSite: "Lax", path: "/", secure: Boolean(https), maxAge: SESSION_MS / 1000,
    });
    return c.json(serialize(merchant));
  });

  app.post("/api/auth/logout", ownPagesOnly, (c) => {
    const session = getCookie(c, SESSION_COOKIE);
    if (session) store.sessions.delete(hashed(session));
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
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
      if (!allowVault(c) || !store.vaults.request(id, VAULTS_PER_HOUR)) {
        return c.json({ error: "Too many new vaults in the last hour. Try again later" }, 429);
      }
    }
    store.merchants.rename(id, name);
    return c.json(serialize(store.merchants.get(id)!));
  });

  app.post("/api/me/api-key", merchantOnly, (c) => {
    const { id } = c.var.merchant;
    if (id === DEFAULT_MERCHANT) return c.json({ error: "This account uses API_KEY from the server environment" }, 400);
    const apiKey = `mux_${randomBytes(32).toString("hex")}`;
    store.merchants.setApiKey(id, hashed(apiKey));
    return c.json({ apiKey });
  });
}
