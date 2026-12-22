import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import type { Context } from "hono";
import { lockedValuation } from "@muxpay/sdk/quotes";
import { invoiceAddress } from "@muxpay/sdk";
import { isTokenAmount, XLM } from "@muxpay/sdk/stellar";
import type { Health, Invoice, Refund } from "@muxpay/sdk/types";
import type { makeX402 } from "./x402";
import type { Config } from "./config";
import type { InvoiceRow, Store } from "./db";
import { TreasuryError } from "./treasury";
import type { makeTreasury } from "./treasury";
import { RefundError } from "./refunds";

type JsonBody = Record<string, unknown>;

async function readBody(c: Context, optional = false): Promise<JsonBody | null> {
  try {
    const text = await c.req.text();
    if (!text && optional) return {};
    const body: unknown = JSON.parse(text);
    return body !== null && typeof body === "object" && !Array.isArray(body) ? body as JsonBody : null;
  } catch {
    return null;
  }
}

function validId(id: string) {
  return /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= (1n << 63n) - 1n;
}

const hash = (value: string) => createHash("sha256").update(value).digest();

export function createApi(
  store: Store,
  config: Config,
  queueRefund: (id: string, requested?: string) => Promise<Refund>,
  treasury?: ReturnType<typeof makeTreasury>,
  x402?: ReturnType<typeof makeX402>,
) {
  const app = new Hono();
  const expected = hash(`Bearer ${config.apiKey}`);
  const serialize = (c: Context, row: InvoiceRow): Invoice => {
    const usd = store.usdInvoice(row.id);
    return {
      ...row,
      metadata: JSON.parse(row.metadata),
      address: invoiceAddress(config.vault, BigInt(row.id)),
      payUri: new URL(`/pay/${row.id}`, c.req.url).href,
      ...(usd && {
        currency: "USD",
        amountUsd: row.amount,
        quotes: usd.quotes,
        dueQuotes: lockedValuation(BigInt(row.amount), usd.quotes, usd.totals).dueQuotes,
      }),
    };
  };

  const treasuryFailure = (c: Context, error: unknown) => {
    if (error instanceof TreasuryError) return c.json({ error: error.message }, error.status);
    console.error("Treasury request failed", error);
    return c.json({ error: "Treasury request failed" }, 502);
  };

  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (c.req.method === "POST" &&
        !timingSafeEqual(expected, hash(c.req.header("Authorization") || ""))) {
      return c.json({ error: "Invalid bearer API key" }, 401);
    }
    await next();
  });

  app.get("/api/health", (c) => c.json({
    status: "ok", network: "testnet", vault: config.vault, rpcUrl: config.rpcUrl,
    acceptedTokens: config.acceptedTokens, refundsEnabled: Boolean(config.operator),
    treasuryEnabled: Boolean(treasury), settlement: config.treasury?.settlement,
  } satisfies Health));

  app.post("/api/invoices", async (c) => {
    const body = await readBody(c);
    if (!body || (body.currency !== undefined && body.currency !== "USD")) {
      return c.json({ error: "Currency must be USD or omitted" }, 400);
    }
    const amount = body.currency === "USD" ? body.amountUsd : body.amount;
    if (!isTokenAmount(amount)) return c.json({ error: "Amount must be a positive i128 string" }, 400);
    const token = body.token ?? (config.acceptedTokens.includes(XLM) ? XLM : config.acceptedTokens[0]);
    if (typeof token !== "string" || !config.acceptedTokens.includes(token)) {
      return c.json({ error: "Token is not accepted" }, 400);
    }
    const description = body.description ?? "";
    const expiresInSec = body.expiresInSec ?? 86_400;
    if (typeof description !== "string" || description.length > 1000 ||
        typeof expiresInSec !== "number" || !Number.isSafeInteger(expiresInSec) ||
        expiresInSec < 1 || expiresInSec > 31_536_000) {
      return c.json({ error: "Description exceeds 1,000 characters or expiration is outside 1 to 31,536,000 seconds" }, 400);
    }
    try {
      if (body.currency === "USD" && !treasury) throw new TreasuryError("USD invoices are disabled", 503);
      const quotes = body.currency === "USD" ? await treasury!.lockQuotes(amount) : undefined;
      const { id } = store.create(amount, token, description, expiresInSec, quotes);
      return c.json(serialize(c, store.invoice(id)!), 201);
    } catch (error) {
      return treasuryFailure(c, error);
    }
  });

  app.get("/api/invoices", (c) => {
    store.expire();
    return c.json(store.invoices().map((row) => serialize(c, row)));
  });

  app.get("/api/invoices/:id/x402", (c) => {
    const { id } = c.req.param();
    if (!validId(id) || !store.invoice(id)) return c.json({ error: "Invoice not found" }, 404);
    if (!x402) return c.json({ error: "Payment settlement is disabled" }, 503);
    return x402.handle(c, id);
  });

  app.get("/api/invoices/:id", (c) => {
    store.expire();
    const { id } = c.req.param();
    const row = validId(id) ? store.invoice(id) : undefined;
    if (!row) return c.json({ error: "Invoice not found" }, 404);
    const payments = store.payments(id);
    return c.json({
      ...serialize(c, row), payments, refunds: store.refunds(id),
      refundableAmount: store.refundBalance(row, payments).remaining.toString(),
    });
  });

  app.post("/api/invoices/:id/refund", async (c) => {
    const { id } = c.req.param();
    if (!validId(id)) return c.json({ error: "Invoice not found" }, 404);
    const body = await readBody(c, true);
    if (!body || (body.amount !== undefined && !isTokenAmount(body.amount))) {
      return c.json({ error: "Amount must be a positive i128 string" }, 400);
    }
    try {
      return c.json(await queueRefund(id, body.amount as string | undefined), 202);
    } catch (error) {
      if (error instanceof RefundError) return c.json({ error: error.message }, error.status);
      console.error("Could not prepare refund", error);
      return c.json({ error: "Could not prepare the refund transaction" }, 502);
    }
  });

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

  app.get("/api/balances", async (c) => {
    if (!treasury) return c.json({ error: "Treasury is disabled" }, 503);
    try {
      return c.json(await treasury.balances());
    } catch (error) {
      return treasuryFailure(c, error);
    }
  });

  const sweep = async (c: Context, previewOnly = false) => {
    if (!treasury) return c.json({ error: "Treasury is disabled" }, 503);
    const body = await readBody(c);
    const route = body?.route ?? "demo";
    if (!body || typeof body.token !== "string" ||
        (body.amount !== undefined && !isTokenAmount(body.amount)) ||
        (route !== "demo" && route !== "soroswap-usdc")) {
      return c.json({ error: "Supply a token, an optional positive amount, and a valid route" }, 400);
    }
    try {
      return c.json(await treasury.sweep(body.token, body.amount, route, previewOnly));
    } catch (error) {
      return treasuryFailure(c, error);
    }
  };
  app.post("/api/sweep", (c) => sweep(c));
  app.post("/api/sweep/preview", (c) => sweep(c, true));

  return app;
}
