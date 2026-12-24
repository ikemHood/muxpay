import { randomBytes } from "node:crypto";
import type { Store } from "../db";
import type { ProductRow } from "./rows";

const selectProducts = `SELECT id, merchant_id AS merchantId, name, description, price_usd AS priceUsd,
  archived, created_at AS createdAt FROM products`;

/** What merchants sell. */
export class Products {
  constructor(private readonly store: Store) {}

  create(merchantId: string, name: string, description: string, priceUsd: string) {
    const id = `prod_${randomBytes(12).toString("hex")}`;
    this.store.db.prepare("INSERT INTO products (id, merchant_id, name, description, price_usd, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, merchantId, name, description, priceUsd, Date.now());
    return this.get(id)!;
  }

  get(id: string) {
    const row = this.store.db.prepare(selectProducts + " WHERE id = ?").get(id) as ProductRow | undefined;
    return row && { ...row, archived: Boolean(row.archived) };
  }

  list(merchantId: string) {
    return (this.store.db.prepare(selectProducts + " WHERE merchant_id = ? ORDER BY created_at DESC, rowid DESC")
      .all(merchantId) as unknown as ProductRow[]).map((row) => ({ ...row, archived: Boolean(row.archived) }));
  }

  archive(id: string, merchantId: string) {
    this.store.db.prepare("UPDATE products SET archived = 1 WHERE id = ? AND merchant_id = ?").run(id, merchantId);
  }
}
