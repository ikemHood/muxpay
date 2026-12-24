import { DEFAULT_MERCHANT } from "./rows";
import type { Database } from "./rows";

/** Creates the tables, and brings a database from an earlier version up to date. */
export function migrate(db: Database, vault: string) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS invoices (
      id INTEGER PRIMARY KEY, amount TEXT NOT NULL, token TEXT NOT NULL,
      description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      paid_amount TEXT NOT NULL DEFAULT '0', refunded_amount TEXT NOT NULL DEFAULT '0',
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, metadata TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS usd_invoices (
      invoice_id INTEGER PRIMARY KEY REFERENCES invoices(id),
      quotes TEXT NOT NULL, totals TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS payments (
      tx_hash TEXT NOT NULL, event_id TEXT NOT NULL, invoice_id INTEGER NOT NULL REFERENCES invoices(id),
      sender TEXT NOT NULL, amount TEXT NOT NULL, token TEXT NOT NULL, ledger INTEGER NOT NULL,
      PRIMARY KEY (tx_hash, event_id)
    );
    CREATE INDEX IF NOT EXISTS payments_invoice ON payments(invoice_id);
    CREATE TABLE IF NOT EXISTS refunds (
      tx_hash TEXT PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id),
      recipient TEXT NOT NULL, amount TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      envelope TEXT, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id TEXT PRIMARY KEY, body TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL, delivered_at INTEGER, failed_at INTEGER, last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS conversions (
      event_id TEXT PRIMARY KEY, payment_tx TEXT NOT NULL, invoice_id INTEGER NOT NULL REFERENCES invoices(id),
      token TEXT NOT NULL, amount TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', reason TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, next_attempt_at INTEGER NOT NULL,
      tx_hash TEXT, expires_at INTEGER, amount_out TEXT, output_token TEXT
    );
    CREATE TABLE IF NOT EXISTS crosschain_transfers (
      source_domain INTEGER NOT NULL, burn_tx TEXT NOT NULL, invoice_id INTEGER NOT NULL REFERENCES invoices(id),
      status TEXT NOT NULL DEFAULT 'attesting', tx_hash TEXT, error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, next_attempt_at INTEGER NOT NULL,
      PRIMARY KEY (source_domain, burn_tx, invoice_id)
    );
    CREATE TABLE IF NOT EXISTS cursor (
      id INTEGER PRIMARY KEY CHECK (id = 1), vault TEXT NOT NULL, ledger INTEGER, token TEXT
    );
    CREATE TABLE IF NOT EXISTS cursors (batch INTEGER PRIMARY KEY, ledger INTEGER NOT NULL, token TEXT);
    CREATE TABLE IF NOT EXISTS merchants (
      id TEXT PRIMARY KEY, address TEXT UNIQUE, name TEXT NOT NULL DEFAULT '', vault TEXT UNIQUE,
      vault_status TEXT NOT NULL DEFAULT 'none', salt TEXT, requested_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
      since_ledger INTEGER, deploy_tx TEXT, deploy_expires INTEGER, batch INTEGER,
      api_key_hash TEXT UNIQUE, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, merchant_id TEXT NOT NULL REFERENCES merchants(id), expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS challenges (
      nonce TEXT PRIMARY KEY, address TEXT NOT NULL, message TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL REFERENCES merchants(id), name TEXT NOT NULL,
      description TEXT NOT NULL, price_usd TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    );
  `);
  db.prepare("INSERT OR IGNORE INTO cursor(id, vault) VALUES (1, ?)").run(vault);
  if (db.prepare("SELECT vault FROM cursor WHERE id = 1").get()?.vault !== vault) {
    throw new Error("DB_PATH belongs to a different vault. Use a new database for this vault.");
  }
  // Databases from the single-merchant version gain these columns, and their rows belong to the default merchant.
  addColumn(db, "invoices", "merchant_id", `TEXT NOT NULL DEFAULT '${DEFAULT_MERCHANT}'`);
  addColumn(db, "invoices", "product_id", "TEXT");
  addColumn(db, "refunds", "vault", "TEXT");
  addColumn(db, "refunds", "unsigned_xdr", "TEXT");
  for (const column of ["token", "event_id", "payout_token", "payout_amount"]) addColumn(db, "refunds", column, "TEXT");
  // 0 for a transfer that arrived too late to count towards its dollar invoice.
  addColumn(db, "payments", "counted", "INTEGER NOT NULL DEFAULT 1");
  db.prepare("UPDATE refunds SET vault = ? WHERE vault IS NULL").run(vault);
  // Merchants' own webhooks. Deliveries queued before them were all for the default merchant.
  for (const column of ["webhook_url", "webhook_secret"]) addColumn(db, "merchants", column, "TEXT");
  addColumn(db, "webhook_deliveries", "merchant_id", `TEXT NOT NULL DEFAULT '${DEFAULT_MERCHANT}'`);
  db.exec(`
    CREATE INDEX IF NOT EXISTS invoices_merchant ON invoices(merchant_id);
    DROP INDEX IF EXISTS one_pending_refund;
    CREATE UNIQUE INDEX IF NOT EXISTS one_pending_refund_per_vault ON refunds(vault) WHERE status = 'pending';
  `);
  db.prepare(`INSERT OR IGNORE INTO merchants (id, name, vault, vault_status, batch, created_at)
    VALUES (?, 'Demo merchant', ?, 'ready', 0, ?)`).run(DEFAULT_MERCHANT, vault, Date.now());
  transaction(db, () => {
    db.exec(`INSERT OR IGNORE INTO cursors (batch, ledger, token)
      SELECT 0, ledger, token FROM cursor WHERE token IS NOT NULL`);
    db.exec("UPDATE cursor SET ledger = NULL, token = NULL");
  });
}

function addColumn(db: Database, table: string, column: string, type: string) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(({ name }) => name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

export function transaction<T>(db: Database, write: () => T): T {
  if (db.transactionSync) return db.transactionSync(write);
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
