import type { Hono } from "hono";
import { isTokenAmount } from "@muxpay/sdk/stellar";
import type { Product, PublicProduct } from "@muxpay/sdk/types";
import { requireMerchant } from "../auth";
import type { AppEnv } from "../auth";
import type { ProductRow } from "../db";
import { rateLimit, readBody } from "../http";
import { badReference, defaultToken, lockQuotes, readReference, treasuryFailure, vaultOf } from "./shared";
import type { Services } from "./shared";

// Short, so the locked XLM rate cannot be gamed.
const CHECKOUT_SECONDS = 30 * 60;

/** A merchant's products, and the public checkout that sells them. */
export function productRoutes(app: Hono<AppEnv>, services: Services) {
  const { store, config } = services;
  const merchantOnly = requireMerchant(store, config);
  const product = ({ merchantId: _merchantId, ...rest }: ProductRow): Product => rest;
  const publicProduct = (id: string) => {
    const found = store.products.get(id);
    return found && !found.archived ? found : undefined;
  };

  app.get("/api/products", merchantOnly, (c) => c.json(store.products.list(c.var.merchant.id).map(product)));

  app.post("/api/products", merchantOnly, async (c) => {
    const body = await readBody(c);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const description = body?.description ?? "";
    if (!name || name.length > 100 || typeof description !== "string" || description.length > 500 ||
        !isTokenAmount(body?.priceUsd)) {
      return c.json({ error: "Enter a name of up to 100 characters, a description of up to 500 and a positive price" }, 400);
    }
    return c.json(product(store.products.create(c.var.merchant.id, name, description.trim(), body.priceUsd)), 201);
  });

  app.post("/api/products/:id/archive", merchantOnly, (c) => {
    const id = c.req.param("id");
    store.products.archive(id, c.var.merchant.id);
    const found = store.products.get(id);
    if (found?.merchantId !== c.var.merchant.id) return c.json({ error: "Product not found" }, 404);
    return c.json(product(found));
  });

  app.get("/api/public/products/:id", (c) => {
    const found = publicProduct(c.req.param("id"));
    if (!found) return c.json({ error: "Product not found" }, 404);
    const { id, name, description, priceUsd } = found;
    return c.json({
      id, name, description, priceUsd, merchantName: store.merchants.get(found.merchantId)!.name,
    } satisfies PublicProduct);
  });

  app.post("/api/public/products/:id/checkout", rateLimit(config, 10, 100), async (c) => {
    const found = publicProduct(c.req.param("id"));
    if (!found) return c.json({ error: "Product not found" }, 404);
    if (!vaultOf(store.merchants.get(found.merchantId)!)) {
      return c.json({ error: "This merchant cannot take payments yet" }, 409);
    }
    const reference = readReference((await readBody(c))?.reference);
    if (reference === null) return c.json({ error: badReference }, 400);
    try {
      const { id } = store.invoices.create(found.priceUsd, defaultToken(config), found.name, CHECKOUT_SECONDS,
        await lockQuotes(services, found.priceUsd), found.merchantId, found.id, reference);
      return c.json({ invoiceId: id }, 201);
    } catch (error) {
      return treasuryFailure(c, error);
    }
  });
}
