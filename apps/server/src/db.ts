import { Conversions } from "./db/conversions";
import { Cursors } from "./db/cursors";
import { Invoices } from "./db/invoices";
import { Merchants } from "./db/merchants";
import { Payments } from "./db/payments";
import { Products } from "./db/products";
import { Refunds } from "./db/refunds";
import { Sessions } from "./db/sessions";
import { Transfers } from "./db/transfers";
import { Vaults } from "./db/vaults";
import { Webhooks } from "./db/webhooks";
import { migrate, transaction } from "./db/schema";
import type { Database } from "./db/rows";

export { DEFAULT_MERCHANT } from "./db/rows";
export type * from "./db/rows";
export { paymentStatus } from "./db/status";

/** The server's database. Each part owns its own tables and queries. */
export class Store {
  readonly merchants: Merchants;
  readonly vaults: Vaults;
  readonly sessions: Sessions;
  readonly products: Products;
  readonly invoices: Invoices;
  readonly payments: Payments;
  readonly conversions: Conversions;
  readonly refunds: Refunds;
  readonly transfers: Transfers;
  readonly cursors: Cursors;
  readonly webhooks: Webhooks;

  constructor(readonly db: Database, vault: string, webhooks = false, autoConvert: string[] = []) {
    migrate(db, vault);
    this.merchants = new Merchants(this);
    this.vaults = new Vaults(this);
    this.sessions = new Sessions(this);
    this.products = new Products(this);
    this.invoices = new Invoices(this);
    this.payments = new Payments(this, autoConvert);
    this.conversions = new Conversions(this);
    this.refunds = new Refunds(this);
    this.transfers = new Transfers(this);
    this.cursors = new Cursors(this);
    this.webhooks = new Webhooks(this, webhooks);
  }

  transaction<T>(write: () => T): T {
    return transaction(this.db, write);
  }
}
