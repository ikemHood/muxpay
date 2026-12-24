import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { lockedValuation } from "@muxpay/sdk/quotes";
import { invoiceAddress } from "@muxpay/sdk";
import { isTokenAmount, XLM } from "@muxpay/sdk/stellar";
import type { Health, Invoice, InvoiceDetail, Product, PublicProduct, Refund } from "@muxpay/sdk/types";
import { accountRoutes, publicOrigin, rateLimit, readBody, requireMerchant } from "./auth";
import type { AppEnv } from "./auth";
import type { makeX402 } from "./x402";
import type { Config } from "./config";
import type { InvoiceRow, MerchantRow, ProductRow, Store } from "./db";
import { CrossChainError } from "./crosschain";
import type { makeCrossChain } from "./crosschain";
import { TreasuryError } from "./treasury";
import type { makeTreasury } from "./treasury";
import { RefundError } from "./refunds";

// Short, so the locked XLM rate cannot be gamed.
const CHECKOUT_SECONDS = 30 * 60;

/** A merchant's order number: undefined when absent, null when invalid. */
function readReference(value: unknown) {
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "string" && value.length <= 200 ? value : null;
}
const badReference = "Reference must be text of up to 200 characters";

function validId(id: string) {
  return /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= (1n << 63n) - 1n;
}

export function createApi(
  store: Store,
  config: Config,
  queueRefund: (id: string, requested?: string, eventId?: string) => Promise<Refund>,
  treasury?: ReturnType<typeof makeTreasury>,
  x402?: ReturnType<typeof makeX402>,
  crossChain?: Pick<ReturnType<typeof makeCrossChain>, "register">,
) {
  const app = new Hono<AppEnv>();
  const merchantOnly = requireMerchant(store, config);
  const serialize = (c: Context, row: InvoiceRow): Invoice => {
    const { merchantId, productId: _productId, latePayment, ...invoice } = row;
    const metadata = JSON.parse(row.metadata) as Invoice["metadata"] & { reference?: string };
    const usd = store.usdInvoice(row.id);
    return {
      ...invoice,
      metadata,
      ...(metadata.reference && { reference: metadata.reference }),
      ...(latePayment && { latePayment }),
      address: invoiceAddress(store.merchant(merchantId)!.vault!, BigInt(row.id)),
      payUri: new URL(`/pay/${row.id}`, publicOrigin(c, config)).href,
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
  const vaultOf = (merchant: MerchantRow) => merchant.vaultStatus === "ready" ? merchant.vault : null;
  const noVault = (c: Context) => c.json({ error: "Your vault is not ready yet" }, 409);
  const defaultToken = config.acceptedTokens.includes(XLM) ? XLM : config.acceptedTokens[0];
  const lockQuotes = (amountUsd: string) => {
    if (!treasury) throw new TreasuryError("USD invoices are disabled", 503);
    return treasury.lockQuotes(amountUsd);
  };
  const product = ({ merchantId: _merchantId, ...rest }: ProductRow): Product => rest;
  const publicProduct = (id: string) => {
    const found = store.product(id);
    return found && !found.archived ? found : undefined;
  };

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

  accountRoutes(app, store, config);

  app.get("/api/health", (c) => c.json({
    status: "ok", network: "testnet", vault: config.vault, rpcUrl: config.rpcUrl,
    acceptedTokens: config.acceptedTokens, refundsEnabled: Boolean(config.operator),
    treasuryEnabled: Boolean(treasury), settlement: config.treasury?.settlement,
    autoConvert: Boolean(treasury && config.autoConvert?.length), crossChainEnabled: Boolean(crossChain),
  } satisfies Health));

  app.post("/api/invoices", merchantOnly, async (c) => {
    const merchant = c.var.merchant;
    if (!vaultOf(merchant)) return noVault(c);
    const body = await readBody(c);
    if (!body || (body.currency !== undefined && body.currency !== "USD")) {
      return c.json({ error: "Currency must be USD or omitted" }, 400);
    }
    const amount = body.currency === "USD" ? body.amountUsd : body.amount;
    if (!isTokenAmount(amount)) return c.json({ error: "Amount must be a positive i128 string" }, 400);
    const token = body.token ?? defaultToken;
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
    const reference = readReference(body.reference);
    if (reference === null) return c.json({ error: badReference }, 400);
    try {
      const quotes = body.currency === "USD" ? await lockQuotes(amount) : undefined;
      const { id } = store.create(amount, token, description, expiresInSec, quotes, merchant.id, null, reference);
      return c.json(serialize(c, store.invoice(id)!), 201);
    } catch (error) {
      return treasuryFailure(c, error);
    }
  });

  app.get("/api/invoices", merchantOnly, (c) => {
    store.expire();
    return c.json(store.invoices(c.var.merchant.id, c.req.query("reference")).map((row) => serialize(c, row)));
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
    const merchant = store.invoiceMerchant(id)!;
    return c.json({
      ...serialize(c, row), payments, refunds: store.refunds(id),
      conversions: store.conversions(id), crossChain: store.crossChain(id),
      refundableAmount: store.refundBalance(row, payments).remaining.toString(),
      ...(store.usdInvoice(id) && { paymentRefunds: store.paymentRefunds(id, Boolean(config.refundSwap)) }),
      merchantName: merchant.name, vault: merchant.vault, ...(row.productId && { productId: row.productId }),
    } satisfies InvoiceDetail);
  });

  // Payers report their own cross-chain transfers from the checkout, which has no API key.
  app.post("/api/invoices/:id/crosschain", rateLimit(config, 30, 300), async (c) => {
    if (!crossChain) return c.json({ error: "Cross-chain payments are disabled" }, 503);
    const { id } = c.req.param();
    if (!validId(id)) return c.json({ error: "Invoice not found" }, 404);
    const body = await readBody(c);
    try {
      return c.json(await crossChain.register(id, body?.sourceDomain, body?.burnTxHash), 202);
    } catch (error) {
      if (error instanceof CrossChainError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });

  app.post("/api/invoices/:id/refund", merchantOnly, async (c) => {
    const id = c.req.param("id");
    // Another merchant's invoice looks the same as a missing one.
    if (!validId(id) || store.invoice(id)?.merchantId !== c.var.merchant.id) {
      return c.json({ error: "Invoice not found" }, 404);
    }
    const body = await readBody(c, true);
    if (!body || (body.amount !== undefined && !isTokenAmount(body.amount))) {
      return c.json({ error: "Amount must be a positive i128 string" }, 400);
    }
    if (body.eventId !== undefined && typeof body.eventId !== "string") return c.json({ error: "eventId must be a string" }, 400);
    try {
      return c.json(await queueRefund(id, body.amount as string | undefined, body.eventId as string | undefined), 202);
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
      if (result.txHash && body.amount === undefined) store.skipConversionsBefore(merchant.id, body.token, started);
      return c.json(result);
    } catch (error) {
      return treasuryFailure(c, error);
    }
  };
  app.post("/api/sweep", merchantOnly, (c) => sweep(c));
  app.post("/api/sweep/preview", merchantOnly, (c) => sweep(c, true));

  app.get("/api/products", merchantOnly, (c) => c.json(store.products(c.var.merchant.id).map(product)));

  app.post("/api/products", merchantOnly, async (c) => {
    const body = await readBody(c);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const description = body?.description ?? "";
    if (!name || name.length > 100 || typeof description !== "string" || description.length > 500 ||
        !isTokenAmount(body?.priceUsd)) {
      return c.json({ error: "Enter a name of up to 100 characters, a description of up to 500 and a positive price" }, 400);
    }
    return c.json(product(store.createProduct(c.var.merchant.id, name, description.trim(), body.priceUsd)), 201);
  });

  app.post("/api/products/:id/archive", merchantOnly, (c) => {
    const id = c.req.param("id");
    store.archiveProduct(id, c.var.merchant.id);
    const found = store.product(id);
    if (found?.merchantId !== c.var.merchant.id) return c.json({ error: "Product not found" }, 404);
    return c.json(product(found));
  });

  app.get("/api/public/products/:id", (c) => {
    const found = publicProduct(c.req.param("id"));
    if (!found) return c.json({ error: "Product not found" }, 404);
    const { id, name, description, priceUsd } = found;
    return c.json({
      id, name, description, priceUsd, merchantName: store.merchant(found.merchantId)!.name,
    } satisfies PublicProduct);
  });

  app.post("/api/public/products/:id/checkout", rateLimit(config, 10, 100), async (c) => {
    const found = publicProduct(c.req.param("id"));
    if (!found) return c.json({ error: "Product not found" }, 404);
    if (!vaultOf(store.merchant(found.merchantId)!)) {
      return c.json({ error: "This merchant cannot take payments yet" }, 409);
    }
    const reference = readReference((await readBody(c))?.reference);
    if (reference === null) return c.json({ error: badReference }, 400);
    try {
      const { id } = store.create(found.priceUsd, defaultToken, found.name, CHECKOUT_SECONDS,
        await lockQuotes(found.priceUsd), found.merchantId, found.id, reference);
      return c.json({ invoiceId: id }, 201);
    } catch (error) {
      return treasuryFailure(c, error);
    }
  });

  return app;
}
