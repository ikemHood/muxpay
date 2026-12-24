import type { Context, Hono } from "hono";
import { invoiceAddress } from "@muxpay/sdk";
import { lockedValuation } from "@muxpay/sdk/quotes";
import { isTokenAmount } from "@muxpay/sdk/stellar";
import type { Invoice, InvoiceDetail } from "@muxpay/sdk/types";
import { requireMerchant } from "../auth";
import type { AppEnv } from "../auth";
import { CrossChainError } from "../crosschain";
import type { InvoiceRow } from "../db";
import { publicOrigin, rateLimit, readBody } from "../http";
import { RefundError } from "../refunds";
import { badReference, defaultToken, lockQuotes, noVault, readReference, treasuryFailure, vaultOf } from "./shared";
import type { Services } from "./shared";

function validId(id: string) {
  return /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= (1n << 63n) - 1n;
}

/** Creating, reading, paying and refunding invoices. */
export function invoiceRoutes(app: Hono<AppEnv>, services: Services) {
  const { store, config, queueRefund, x402, crossChain } = services;
  const merchantOnly = requireMerchant(store, config);
  const serialize = (c: Context, row: InvoiceRow): Invoice => {
    const { merchantId, productId: _productId, latePayment, ...invoice } = row;
    const metadata = JSON.parse(row.metadata) as Invoice["metadata"] & { reference?: string };
    const usd = store.invoices.usd(row.id);
    return {
      ...invoice,
      metadata,
      ...(metadata.reference && { reference: metadata.reference }),
      ...(latePayment && { latePayment }),
      address: invoiceAddress(store.merchants.get(merchantId)!.vault!, BigInt(row.id)),
      payUri: new URL(`/pay/${row.id}`, publicOrigin(c, config)).href,
      ...(usd && {
        currency: "USD",
        amountUsd: row.amount,
        quotes: usd.quotes,
        dueQuotes: lockedValuation(BigInt(row.amount), usd.quotes, usd.totals).dueQuotes,
      }),
    };
  };

  app.post("/api/invoices", merchantOnly, async (c) => {
    const merchant = c.var.merchant;
    if (!vaultOf(merchant)) return noVault(c);
    const body = await readBody(c);
    if (!body || (body.currency !== undefined && body.currency !== "USD")) {
      return c.json({ error: "Currency must be USD or omitted" }, 400);
    }
    const amount = body.currency === "USD" ? body.amountUsd : body.amount;
    if (!isTokenAmount(amount)) return c.json({ error: "Amount must be a positive i128 string" }, 400);
    const token = body.token ?? defaultToken(config);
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
      const quotes = body.currency === "USD" ? await lockQuotes(services, amount) : undefined;
      const { id } = store.invoices.create(amount, token, description, expiresInSec, quotes, merchant.id, null, reference);
      return c.json(serialize(c, store.invoices.get(id)!), 201);
    } catch (error) {
      return treasuryFailure(c, error);
    }
  });

  app.get("/api/invoices", merchantOnly, (c) => {
    store.invoices.expire();
    return c.json(store.invoices.list(c.var.merchant.id, c.req.query("reference")).map((row) => serialize(c, row)));
  });

  app.get("/api/invoices/:id/x402", (c) => {
    const { id } = c.req.param();
    if (!validId(id) || !store.invoices.get(id)) return c.json({ error: "Invoice not found" }, 404);
    if (!x402) return c.json({ error: "Payment settlement is disabled" }, 503);
    return x402.handle(c, id);
  });

  app.get("/api/invoices/:id", (c) => {
    store.invoices.expire();
    const { id } = c.req.param();
    const row = validId(id) ? store.invoices.get(id) : undefined;
    if (!row) return c.json({ error: "Invoice not found" }, 404);
    const payments = store.payments.list(id);
    const merchant = store.merchants.ofInvoice(id)!;
    return c.json({
      ...serialize(c, row), payments, refunds: store.refunds.list(id),
      conversions: store.conversions.list(id), crossChain: store.transfers.list(id),
      refundableAmount: store.refunds.balance(row, payments).remaining.toString(),
      ...(store.invoices.usd(id) && { paymentRefunds: store.refunds.options(id, Boolean(config.refundSwap)) }),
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
    if (!validId(id) || store.invoices.get(id)?.merchantId !== c.var.merchant.id) {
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
}
