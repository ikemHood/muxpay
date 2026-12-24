import type { Store } from "../db";
import type { MerchantRow } from "./rows";

export const selectMerchants = `SELECT id, address, name, vault, vault_status AS vaultStatus,
  api_key_hash AS apiKeyHash, created_at AS createdAt FROM merchants`;

/** Merchant accounts. */
export class Merchants {
  constructor(private readonly store: Store) {}

  get(id: string) {
    return this.store.db.prepare(selectMerchants + " WHERE id = ?").get(id) as MerchantRow | undefined;
  }

  byKey(apiKeyHash: string) {
    return this.store.db.prepare(selectMerchants + " WHERE api_key_hash = ?").get(apiKeyHash) as MerchantRow | undefined;
  }

  ofInvoice(invoiceId: string) {
    return this.store.db.prepare(selectMerchants + " WHERE id = (SELECT merchant_id FROM invoices WHERE id = ?)")
      .get(invoiceId) as (MerchantRow & { vault: string }) | undefined;
  }

  rename(id: string, name: string) {
    this.store.db.prepare("UPDATE merchants SET name = ? WHERE id = ?").run(name, id);
  }

  setApiKey(id: string, apiKeyHash: string) {
    this.store.db.prepare("UPDATE merchants SET api_key_hash = ? WHERE id = ?").run(apiKeyHash, id);
  }
}
