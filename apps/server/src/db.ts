import { randomBytes, randomUUID } from "node:crypto";
import type { SQLInputValue, SQLOutputValue } from "node:sqlite";
import { lockedValuation } from "@muxpay/sdk/quotes";
import type { TransferEvent } from "@muxpay/sdk";
import { CCTP_FORWARDER } from "@muxpay/sdk/cctp";
import type {
  Conversion, CrossChainTransfer, Invoice, InvoiceStatus, LockedQuote, Merchant, Payment, PaymentRefund, Product, Refund, WebhookEvent,
} from "@muxpay/sdk/types";

type Row = Record<string, SQLOutputValue>;
/** The part of node:sqlite's DatabaseSync that the server uses. */
export interface Database {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...values: SQLInputValue[]): { changes: number | bigint };
    get(...values: SQLInputValue[]): Row | undefined;
    all(...values: SQLInputValue[]): Row[];
  };
  /** Replaces BEGIN and COMMIT on hosts that do not allow them. */
  transactionSync?<T>(write: () => T): T;
}

/** The built-in merchant, configured by VAULT_ID and API_KEY. */
export const DEFAULT_MERCHANT = "default";
// getEvents takes five topic rows per filter, one for each vault.
const BATCH_SIZE = 5;

export type InvoiceRow = Omit<Invoice, "address" | "payUri" | "metadata" | "currency" | "amountUsd" | "quotes" | "dueQuotes"> &
  { metadata: string; merchantId: string; productId: string | null };
export interface RefundRow extends Omit<Refund, "unsignedXdr" | "eventId" | "payoutToken" | "payoutAmount"> {
  invoiceId: string;
  eventId: string | null;
  payoutToken: string | null;
  vault: string;
  /** Signed by the server, which resubmits it. Null when the vault owner signs. */
  envelope: string | null;
  unsignedXdr: string | null;
  expiresAt: number;
}
export interface MerchantRow {
  id: string;
  address: string | null;
  name: string;
  vault: string | null;
  vaultStatus: Merchant["vaultStatus"];
  apiKeyHash: string | null;
  createdAt: number;
}
export interface VaultJob {
  id: string;
  address: string;
  salt: string;
  attempts: number;
  sinceLedger: number | null;
  deployTx: string | null;
  deployExpires: number | null;
}
export type ProductRow = Product & { merchantId: string };
export interface ConversionRow {
  eventId: string;
  vault: string;
  token: string;
  amount: string;
  attempts: number;
  txHash: string | null;
  expiresAt: number | null;
}
export interface TransferRow { sourceDomain: number; burnTxHash: string; invoiceId: string; status: CrossChainTransfer["status"]; txHash: string | null; createdAt: number }
export interface Cursor { ledger: number; token: string }
/** A null token means the next poll starts at `ledger`. */
export interface SavedCursor { ledger: number; token: string | null }
export interface Delivery { id: string; body: string; attempts: number }

export function paymentStatus(
  amount: bigint, paid: bigint, refunded = 0n, expired = false,
): InvoiceStatus {
  if (refunded > 0n && refunded >= paid) return "refunded";
  if (paid > amount) return "overpaid";
  if (paid === amount) return "paid";
  if (expired) return "expired";
  return paid > 0n ? "partial" : "pending";
}

const paymentEvent: Partial<Record<InvoiceStatus, WebhookEvent["type"]>> = {
  paid: "invoice.paid",
  partial: "invoice.partially_paid",
  expired: "invoice.partially_paid",
  overpaid: "invoice.overpaid",
};

// Soroban RPC cursors start with a TOID, whose upper 32 bits are the ledger.
function cursorLedger(token: string) {
  const toid = /^(\d+)-/.exec(token)?.[1];
  return toid === undefined ? Infinity : Number(BigInt(toid) >> 32n);
}

// SQLite returns null for fields the API leaves out.
function dropNulls<T extends object>(row: T) {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as T;
}

const selectInvoices = `SELECT CAST(id AS TEXT) AS id, amount, token, description, status,
  paid_amount AS paidAmount, refunded_amount AS refundedAmount, created_at AS createdAt,
  expires_at AS expiresAt, metadata, merchant_id AS merchantId, product_id AS productId,
  (SELECT CASE count(*) WHEN 0 THEN NULL WHEN count(r.event_id) THEN 'refunded' ELSE 'received' END FROM payments p
    LEFT JOIN refunds r ON r.event_id = p.event_id AND r.status = 'succeeded'
    WHERE p.invoice_id = invoices.id AND p.counted = 0) AS latePayment FROM invoices`;
const selectRefunds = `SELECT tx_hash AS txHash, CAST(invoice_id AS TEXT) AS invoiceId, recipient AS "to",
  amount, coalesce(token, (SELECT token FROM invoices WHERE id = invoice_id)) AS token, status, vault, envelope,
  unsigned_xdr AS unsignedXdr, expires_at AS expiresAt, event_id AS eventId, payout_token AS payoutToken FROM refunds`;
const selectMerchants = `SELECT id, address, name, vault, vault_status AS vaultStatus,
  api_key_hash AS apiKeyHash, created_at AS createdAt FROM merchants`;
const selectProducts = `SELECT id, merchant_id AS merchantId, name, description, price_usd AS priceUsd,
  archived, created_at AS createdAt FROM products`;

export class Store {
  constructor(readonly db: Database, vault: string, private readonly webhooks = false,
    private readonly autoConvert: string[] = []) {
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
    this.addColumn("invoices", "merchant_id", `TEXT NOT NULL DEFAULT '${DEFAULT_MERCHANT}'`);
    this.addColumn("invoices", "product_id", "TEXT");
    this.addColumn("refunds", "vault", "TEXT");
    this.addColumn("refunds", "unsigned_xdr", "TEXT");
    for (const column of ["token", "event_id", "payout_token", "payout_amount"]) this.addColumn("refunds", column, "TEXT");
    // 0 for a transfer that arrived too late to count towards its dollar invoice.
    this.addColumn("payments", "counted", "INTEGER NOT NULL DEFAULT 1");
    db.prepare("UPDATE refunds SET vault = ? WHERE vault IS NULL").run(vault);
    db.exec(`
      CREATE INDEX IF NOT EXISTS invoices_merchant ON invoices(merchant_id);
      DROP INDEX IF EXISTS one_pending_refund;
      CREATE UNIQUE INDEX IF NOT EXISTS one_pending_refund_per_vault ON refunds(vault) WHERE status = 'pending';
    `);
    db.prepare(`INSERT OR IGNORE INTO merchants (id, name, vault, vault_status, batch, created_at)
      VALUES (?, 'Demo merchant', ?, 'ready', 0, ?)`).run(DEFAULT_MERCHANT, vault, Date.now());
    this.transaction(() => {
      db.exec(`INSERT OR IGNORE INTO cursors (batch, ledger, token)
        SELECT 0, ledger, token FROM cursor WHERE token IS NOT NULL`);
      db.exec("UPDATE cursor SET ledger = NULL, token = NULL");
    });
  }

  private addColumn(table: string, column: string, type: string) {
    if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some(({ name }) => name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  transaction<T>(write: () => T): T {
    if (this.db.transactionSync) return this.db.transactionSync(write);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  create(amount: string, token: string, description: string, expiresInSec: number, quotes?: LockedQuote[],
    merchantId = DEFAULT_MERCHANT, productId: string | null = null, reference?: string) {
    return this.transaction(() => this.insertInvoice(amount, token, description, expiresInSec, quotes, merchantId, productId, reference));
  }

  private insertInvoice(amount: string, token: string, description: string, expiresInSec: number,
    quotes: LockedQuote[] | undefined, merchantId: string, productId: string | null, reference?: string) {
    const now = Date.now();
    const insert = this.db.prepare(`INSERT OR IGNORE INTO invoices
      (id, amount, token, description, created_at, expires_at, merchant_id, product_id, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING CAST(id AS TEXT) AS id`);
    for (;;) {
      const id = (randomBytes(8).readBigUInt64BE() >> 1n) || 1n;
      const invoice = insert.get(id, amount, token, description, now, now + expiresInSec * 1000, merchantId, productId,
        JSON.stringify({ reference }));
      if (invoice) {
        if (quotes) this.db.prepare("INSERT INTO usd_invoices (invoice_id, quotes) VALUES (?, ?)").run(id, JSON.stringify(quotes));
        return invoice as { id: string };
      }
    }
  }

  invoice(id: string) {
    return this.db.prepare(selectInvoices + " WHERE id = ?").get(id) as InvoiceRow | undefined;
  }

  invoices(merchantId: string, reference?: string) {
    return this.db.prepare(selectInvoices + ` WHERE merchant_id = ? ${reference === undefined ? "" : "AND json_extract(metadata, '$.reference') = ?"}
      ORDER BY created_at DESC, id DESC`).all(...(reference === undefined ? [merchantId] : [merchantId, reference])) as InvoiceRow[];
  }

  payments(id: string) {
    return this.db.prepare(`SELECT tx_hash AS txHash, event_id AS eventId, CAST(invoice_id AS TEXT) AS invoiceId,
      sender AS "from", amount, token, ledger, counted FROM payments WHERE invoice_id = ?
      ORDER BY ledger, event_id`).all(id).map(({ counted, ...payment }) =>
        ({ ...payment, ...(counted === 0 && { late: true }) }) as unknown as Payment);
  }

  usdInvoice(id: string) {
    const row = this.db.prepare("SELECT quotes, totals FROM usd_invoices WHERE invoice_id = ?")
      .get(id) as { quotes: string; totals: string } | undefined;
    return row && { quotes: JSON.parse(row.quotes) as LockedQuote[], totals: JSON.parse(row.totals) as Record<string, string> };
  }

  refundBalance(invoice: InvoiceRow, payments = this.payments(invoice.id)) {
    if (this.usdInvoice(invoice.id)) return { originalPayer: undefined, remaining: 0n };
    const matching = payments.filter((payment) => payment.token === invoice.token &&
      // Circle's forwarder is not the payer. Refunding it would strand the money.
      payment.from !== CCTP_FORWARDER);
    const originalPayer = matching[0]?.from;
    let remaining = -BigInt(invoice.refundedAmount);
    for (const payment of matching) {
      if (payment.from === originalPayer) remaining += BigInt(payment.amount);
    }
    return { originalPayer, remaining: remaining > 0n ? remaining : 0n };
  }

  expire() {
    this.db.prepare(`UPDATE invoices SET status = 'expired' WHERE status IN ('pending', 'partial')
      AND expires_at <= ?`).run(Date.now());
  }

  cursor(batch = 0) {
    return this.db.prepare("SELECT ledger, token FROM cursors WHERE batch = ?").get(batch) as SavedCursor | undefined;
  }

  /** `vaults` is how many vaults the poll covered. If more have joined since, the cursor must not move. */
  saveCursor(cursor: SavedCursor, batch = 0, vaults?: number) {
    if (vaults !== undefined && this.batchSize(batch) !== vaults) return;
    this.db.prepare(`INSERT INTO cursors (batch, ledger, token) VALUES (?, ?, ?)
      ON CONFLICT (batch) DO UPDATE SET ledger = excluded.ledger, token = excluded.token`)
      .run(batch, cursor.ledger, cursor.token);
  }

  private batchSize(batch: number) {
    return this.db.prepare("SELECT count(*) AS count FROM merchants WHERE batch = ?").get(batch)!.count as number;
  }

  watchBatches() {
    const batches = new Map<number, string[]>();
    for (const row of this.db.prepare("SELECT batch, vault FROM merchants WHERE batch IS NOT NULL ORDER BY batch, rowid").all()) {
      const batch = row.batch as number;
      batches.set(batch, [...batches.get(batch) ?? [], row.vault as string]);
    }
    return [...batches].map(([batch, vaults]) => ({ batch, vaults }));
  }

  merchant(id: string) {
    return this.db.prepare(selectMerchants + " WHERE id = ?").get(id) as MerchantRow | undefined;
  }

  merchantByKey(apiKeyHash: string) {
    return this.db.prepare(selectMerchants + " WHERE api_key_hash = ?").get(apiKeyHash) as MerchantRow | undefined;
  }

  invoiceMerchant(invoiceId: string) {
    return this.db.prepare(selectMerchants + " WHERE id = (SELECT merchant_id FROM invoices WHERE id = ?)")
      .get(invoiceId) as (MerchantRow & { vault: string }) | undefined;
  }

  signIn(address: string) {
    this.db.prepare("INSERT OR IGNORE INTO merchants (id, address, created_at) VALUES (?, ?, ?)")
      .run(`mer_${randomBytes(12).toString("hex")}`, address, Date.now());
    return this.db.prepare(selectMerchants + " WHERE address = ?").get(address) as unknown as MerchantRow;
  }

  renameMerchant(id: string, name: string) {
    this.db.prepare("UPDATE merchants SET name = ? WHERE id = ?").run(name, id);
  }

  setApiKey(id: string, apiKeyHash: string) {
    this.db.prepare("UPDATE merchants SET api_key_hash = ? WHERE id = ?").run(apiKeyHash, id);
  }

  /** Queues vault creation, unless too many were requested in the last hour. */
  requestVault(id: string, perHour: number) {
    return this.transaction(() => {
      const now = Date.now();
      const recent = this.db.prepare("SELECT count(*) AS count FROM merchants WHERE requested_at > ?")
        .get(now - 3_600_000)!.count as number;
      if (recent >= perHour) return false;
      // The salt never changes, so a merchant can only ever get one vault address.
      this.db.prepare(`UPDATE merchants SET vault_status = 'creating', salt = coalesce(salt, ?), requested_at = ?,
        attempts = 0, deploy_tx = NULL, deploy_expires = NULL WHERE id = ? AND vault_status IN ('none', 'failed')`)
        .run(randomBytes(32).toString("hex"), now, id);
      return true;
    });
  }

  nextVault() {
    return this.db.prepare(`SELECT id, address, salt, attempts, since_ledger AS sinceLedger, deploy_tx AS deployTx,
      deploy_expires AS deployExpires FROM merchants WHERE vault_status = 'creating' ORDER BY requested_at, rowid LIMIT 1`)
      .get() as VaultJob | undefined;
  }

  countVaultAttempt(id: string) {
    this.db.prepare("UPDATE merchants SET attempts = attempts + 1 WHERE id = ?").run(id);
  }

  /** Saved before the transaction is sent. `ledger` is from before the vault could exist. */
  recordDeploy(id: string, txHash: string, expiresAt: number, ledger: number) {
    this.db.prepare(`UPDATE merchants SET deploy_tx = ?, deploy_expires = ?, since_ledger = coalesce(since_ledger, ?)
      WHERE id = ?`).run(txHash, expiresAt, ledger, id);
  }

  failVault(id: string) {
    this.db.prepare("UPDATE merchants SET vault_status = 'failed' WHERE id = ?").run(id);
  }

  /** Marks the vault ready and starts watching it, rewinding its batch so that no payment to it is skipped. */
  vaultReady(id: string, vault: string, since: number) {
    this.transaction(() => {
      const watched = this.db.prepare("SELECT count(*) AS count FROM merchants WHERE batch IS NOT NULL").get()!.count as number;
      const batch = Math.floor(watched / BATCH_SIZE);
      const updated = this.db.prepare(`UPDATE merchants SET vault = ?, vault_status = 'ready', batch = ?
        WHERE id = ? AND vault_status = 'creating'`).run(vault, batch, id);
      if (updated.changes === 0) return;
      const cursor = this.cursor(batch);
      const position = !cursor ? Infinity : cursor.token ? cursorLedger(cursor.token) : cursor.ledger;
      if (position > since) this.saveCursor({ ledger: since, token: null }, batch);
    });
  }

  createChallenge(nonce: string, address: string, message: string, expiresAt: number) {
    this.db.prepare("DELETE FROM challenges WHERE expires_at <= ?").run(Date.now());
    this.db.prepare("INSERT INTO challenges (nonce, address, message, expires_at) VALUES (?, ?, ?, ?)")
      .run(nonce, address, message, expiresAt);
  }

  /** Each challenge can be read once, whether or not the signature turns out to be valid. */
  takeChallenge(nonce: string) {
    const row = this.db.prepare("DELETE FROM challenges WHERE nonce = ? RETURNING address, message, expires_at AS expiresAt")
      .get(nonce) as { address: string; message: string; expiresAt: number } | undefined;
    return row && row.expiresAt > Date.now() ? row : undefined;
  }

  createSession(tokenHash: string, merchantId: string, expiresAt: number) {
    this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
    this.db.prepare("INSERT INTO sessions (token_hash, merchant_id, expires_at) VALUES (?, ?, ?)")
      .run(tokenHash, merchantId, expiresAt);
  }

  sessionMerchant(tokenHash: string) {
    return this.db.prepare(selectMerchants + " WHERE id = (SELECT merchant_id FROM sessions WHERE token_hash = ? AND expires_at > ?)")
      .get(tokenHash, Date.now()) as MerchantRow | undefined;
  }

  deleteSession(tokenHash: string) {
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
  }

  createProduct(merchantId: string, name: string, description: string, priceUsd: string) {
    const id = `prod_${randomBytes(12).toString("hex")}`;
    this.db.prepare("INSERT INTO products (id, merchant_id, name, description, price_usd, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, merchantId, name, description, priceUsd, Date.now());
    return this.product(id)!;
  }

  product(id: string) {
    const row = this.db.prepare(selectProducts + " WHERE id = ?").get(id) as ProductRow | undefined;
    return row && { ...row, archived: Boolean(row.archived) };
  }

  products(merchantId: string) {
    return (this.db.prepare(selectProducts + " WHERE merchant_id = ? ORDER BY created_at DESC, rowid DESC")
      .all(merchantId) as unknown as ProductRow[]).map((row) => ({ ...row, archived: Boolean(row.archived) }));
  }

  archiveProduct(id: string, merchantId: string) {
    this.db.prepare("UPDATE products SET archived = 1 WHERE id = ? AND merchant_id = ?").run(id, merchantId);
  }

  recordPayment(event: TransferEvent, eventId: string, closedAt: string) {
    if (event.toMuxedId === undefined || event.amount <= 0n) return;
    const id = event.toMuxedId.toString();
    const invoice = this.invoice(id);
    if (!invoice) {
      console.warn(`Payment for unknown invoice ${id}: ${event.txHash}`);
      return;
    }
    if (Date.parse(closedAt) < Math.floor(invoice.createdAt / 1000) * 1000) {
      console.warn(`Payment predates invoice ${id}: ${event.txHash}`);
      return;
    }
    if (event.to !== this.invoiceMerchant(id)!.vault) {
      console.warn(`Payment for invoice ${id} went to another vault: ${event.txHash}`);
      return;
    }
    const inserted = this.db.prepare(`INSERT OR IGNORE INTO payments
      (tx_hash, event_id, invoice_id, sender, amount, token, ledger) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(event.txHash, eventId, id, event.from, event.amount.toString(), event.token, event.ledger);
    if (inserted.changes === 0) return;
    const usd = this.usdInvoice(id);
    let paid: bigint;
    if (usd) {
      if (!(Date.parse(closedAt) < invoice.expiresAt) || !usd.quotes.some((quote) => quote.token === event.token)) {
        this.db.prepare("UPDATE payments SET counted = 0 WHERE tx_hash = ? AND event_id = ?").run(event.txHash, eventId);
        return;
      }
      usd.totals[event.token] = (BigInt(usd.totals[event.token] ?? "0") + event.amount).toString();
      this.db.prepare("UPDATE usd_invoices SET totals = ? WHERE invoice_id = ?").run(JSON.stringify(usd.totals), id);
      if (this.autoConvert.includes(event.token)) {
        const now = Date.now();
        this.db.prepare(`INSERT INTO conversions (event_id, payment_tx, invoice_id, token, amount, created_at, next_attempt_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(eventId, event.txHash, id, event.token, event.amount.toString(), now, now);
      }
      paid = lockedValuation(BigInt(invoice.amount), usd.quotes, usd.totals).paid;
    } else {
      if (event.token !== invoice.token) {
        console.warn(`Unexpected token for invoice ${id}: ${event.token}`);
        return;
      }
      paid = BigInt(invoice.paidAmount) + event.amount;
    }
    // CCTP amounts have one decimal less, so payers round up. That remainder is not an overpayment.
    const excess = paid - BigInt(invoice.amount);
    if (event.from === CCTP_FORWARDER && excess > 0n && excess <= 10n) paid = BigInt(invoice.amount);
    const status = paymentStatus(BigInt(invoice.amount), paid, BigInt(invoice.refundedAmount), invoice.expiresAt <= Date.now());
    this.db.prepare("UPDATE invoices SET paid_amount = ?, status = ? WHERE id = ?").run(paid.toString(), status, id);
    const type = paymentEvent[status];
    if (type) {
      this.enqueue({
        type, invoiceId: id, txHash: event.txHash,
        amount: event.amount.toString(), token: event.token, status,
      });
    }
  }

  conversions(id: string): Conversion[] {
    return (this.db.prepare(`SELECT payment_tx AS paymentTxHash, token, amount, status, reason, tx_hash AS txHash,
      amount_out AS amountOut, output_token AS outputToken FROM conversions WHERE invoice_id = ? ORDER BY rowid`)
      .all(id) as (Record<string, SQLOutputValue> & Conversion)[]).map(dropNulls);
  }

  nextConversion() {
    // An already signed conversion must be settled before another one uses the operator account.
    return this.db.prepare(`SELECT c.event_id AS eventId, m.vault, c.token, c.amount, c.attempts, c.tx_hash AS txHash,
      c.expires_at AS expiresAt FROM conversions c JOIN invoices i ON i.id = c.invoice_id JOIN merchants m ON m.id = i.merchant_id
      WHERE c.status = 'pending' AND (c.tx_hash IS NOT NULL OR (c.next_attempt_at <= ? AND NOT EXISTS
        (SELECT 1 FROM refunds r WHERE r.event_id = c.event_id AND r.status = 'pending')))
      ORDER BY c.tx_hash IS NULL, c.next_attempt_at, c.rowid LIMIT 1`).get(Date.now()) as ConversionRow | undefined;
  }

  /** Units of this token that later payments to the same vault are still waiting to convert. */
  laterDeposits(row: ConversionRow) {
    return this.db.prepare(`SELECT c.amount FROM conversions c JOIN invoices i ON i.id = c.invoice_id
      JOIN merchants m ON m.id = i.merchant_id WHERE c.status = 'pending' AND m.vault = ? AND c.token = ?
      AND c.rowid > (SELECT rowid FROM conversions WHERE event_id = ?) AND NOT EXISTS
        (SELECT 1 FROM refunds r WHERE r.event_id = c.event_id AND r.status = 'pending')`)
      .all(row.vault, row.token, row.eventId).reduce((sum, { amount }) => sum + BigInt(amount as string), 0n);
  }

  signConversion(eventId: string, txHash: string, expiresAt: number) {
    // A refund may have been prepared while this was being signed. Only one of them may spend the payment.
    const signed = this.db.prepare(`UPDATE conversions SET tx_hash = ?, expires_at = ? WHERE event_id = ? AND NOT EXISTS
      (SELECT 1 FROM refunds r WHERE r.event_id = conversions.event_id AND r.status != 'failed')`).run(txHash, expiresAt, eventId);
    if (signed.changes === 0) throw new Error("This payment is being refunded");
  }

  finishConversion(eventId: string, amountOut: string, outputToken: string) {
    this.db.prepare(`UPDATE conversions SET status = 'succeeded', reason = NULL, amount_out = ?, output_token = ?
      WHERE event_id = ?`).run(amountOut, outputToken, eventId);
  }

  retryConversion(row: ConversionRow, reason: string) {
    const delay = Math.min(600_000, 30_000 * 2 ** Math.min(row.attempts, 5));
    this.db.prepare(`UPDATE conversions SET tx_hash = NULL, expires_at = NULL, reason = ?, attempts = attempts + 1,
      next_attempt_at = ? WHERE event_id = ?`).run(reason, Date.now() + delay, row.eventId);
  }

  skipConversion(eventId: string, reason: string) {
    this.db.prepare("UPDATE conversions SET status = 'skipped', reason = ? WHERE event_id = ?").run(reason, eventId);
  }

  /** A manual sweep of the whole balance already converted these payments. */
  skipConversionsBefore(merchantId: string, token: string, time: number) {
    this.db.prepare(`UPDATE conversions SET status = 'skipped', reason = 'ConvertedManually'
      WHERE status = 'pending' AND tx_hash IS NULL AND token = ? AND created_at < ?
      AND invoice_id IN (SELECT id FROM invoices WHERE merchant_id = ?)`).run(token, time, merchantId);
  }

  crossChain(id: string): CrossChainTransfer[] {
    return (this.db.prepare(`SELECT source_domain AS sourceDomain, burn_tx AS burnTxHash, status, tx_hash AS txHash, error
      FROM crosschain_transfers WHERE invoice_id = ? ORDER BY rowid`).all(id) as (Record<string, SQLOutputValue> & CrossChainTransfer)[])
      .map(dropNulls);
  }

  transfer(sourceDomain: number, burnTxHash: string, invoiceId: string) {
    return this.db.prepare(`SELECT source_domain AS sourceDomain, burn_tx AS burnTxHash, CAST(invoice_id AS TEXT) AS invoiceId,
      status, tx_hash AS txHash, created_at AS createdAt FROM crosschain_transfers
      WHERE source_domain = ? AND burn_tx = ? AND invoice_id = ?`).get(sourceDomain, burnTxHash, invoiceId) as TransferRow | undefined;
  }

  openTransfers() {
    return this.db.prepare("SELECT count(*) AS count FROM crosschain_transfers WHERE status IN ('attesting', 'delivering')")
      .get()!.count as number;
  }

  saveTransfer(sourceDomain: number, burnTxHash: string, invoiceId: string) {
    const now = Date.now();
    this.db.prepare(`INSERT INTO crosschain_transfers (source_domain, burn_tx, invoice_id, created_at, next_attempt_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET status = 'attesting', error = NULL, attempts = 0,
      created_at = excluded.created_at, next_attempt_at = excluded.next_attempt_at WHERE status = 'failed'`)
      .run(sourceDomain, burnTxHash, invoiceId, now, now);
  }

  dueTransfers() {
    return this.db.prepare(`SELECT source_domain AS sourceDomain, burn_tx AS burnTxHash, CAST(invoice_id AS TEXT) AS invoiceId,
      status, tx_hash AS txHash, created_at AS createdAt FROM crosschain_transfers
      WHERE status IN ('attesting', 'delivering') AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 10`)
      .all(Date.now()) as (Record<string, SQLOutputValue> & TransferRow)[];
  }

  updateTransfer(row: Pick<TransferRow, "sourceDomain" | "burnTxHash" | "invoiceId">, status: CrossChainTransfer["status"], txHash: string | null = null, error: string | null = null) {
    this.db.prepare(`UPDATE crosschain_transfers SET status = ?, tx_hash = ?, error = ?
      WHERE source_domain = ? AND burn_tx = ? AND invoice_id = ?`)
      .run(status, txHash, error, row.sourceDomain, row.burnTxHash, row.invoiceId);
  }

  delayTransfer(row: TransferRow) {
    // Poll quickly while a payer is likely waiting, then every minute.
    this.db.prepare(`UPDATE crosschain_transfers SET attempts = attempts + 1,
      next_attempt_at = ? + CASE WHEN attempts < 60 THEN 3000 ELSE 60000 END
      WHERE source_domain = ? AND burn_tx = ? AND invoice_id = ?`)
      .run(Date.now(), row.sourceDomain, row.burnTxHash, row.invoiceId);
  }

  refunds(id: string): Refund[] {
    return (this.db.prepare(`SELECT tx_hash AS txHash, recipient AS "to", amount,
      coalesce(token, (SELECT token FROM invoices WHERE id = invoice_id)) AS token, status, event_id AS eventId,
      payout_token AS payoutToken, payout_amount AS payoutAmount FROM refunds WHERE invoice_id = ? ORDER BY rowid DESC`)
      .all(id) as (Record<string, SQLOutputValue> & Refund)[]).map(dropNulls);
  }

  /** How each payment on a dollar invoice can be returned: as it came, or by swapping its proceeds back. */
  paymentRefunds(id: string, canSwap: boolean): PaymentRefund[] {
    const rows = this.db.prepare(`SELECT p.event_id AS eventId, p.sender AS "to", p.token, p.amount,
      c.status AS conversion, c.tx_hash AS conversionTx, c.amount_out AS amountOut, c.output_token AS outputToken,
      (SELECT status FROM refunds r WHERE r.event_id = p.event_id AND r.status != 'failed') AS refund
      FROM payments p LEFT JOIN conversions c ON c.event_id = p.event_id
      WHERE p.invoice_id = ? ORDER BY p.ledger, p.event_id`).all(id) as Record<string, string | null>[];
    return rows.map((row) => {
      const payment = { eventId: row.eventId!, to: row.to!, token: row.token! };
      const no = (unavailable: PaymentRefund["unavailable"]) => ({ ...payment, unavailable });
      if (row.refund) return no(row.refund === "pending" ? "processing" : "refunded");
      // Circle's forwarder is not the customer. Refunding it would strand the money.
      if (payment.to === CCTP_FORWARDER) return no("cross_chain");
      if (row.conversion === "skipped") return no("proceeds_unknown");
      if (row.conversion === "pending" && row.conversionTx) return no("converting");
      if (row.conversion !== "succeeded") return { ...payment, spend: { token: payment.token, amount: row.amount! } };
      return canSwap ? { ...payment, spend: { token: row.outputToken!, amount: row.amountOut! } } : no("swap_disabled");
    });
  }

  /** The dollars each unrefunded payment counted for. The last one takes the rounding remainder. */
  private paymentValue(invoice: InvoiceRow, eventId: string) {
    const usd = this.usdInvoice(invoice.id)!;
    const open = this.db.prepare(`SELECT event_id AS eventId, token, amount FROM payments p WHERE invoice_id = ? AND counted = 1
      AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.event_id = p.event_id AND r.status = 'succeeded' AND r.event_id != ?)`)
      .all(invoice.id, eventId) as { eventId: string; token: string; amount: string }[];
    const payment = open.find((row) => row.eventId === eventId);
    if (!payment) return 0n;
    const remaining = BigInt(invoice.paidAmount) - BigInt(invoice.refundedAmount);
    if (open.length === 1) return remaining;
    const { paid } = lockedValuation(BigInt(invoice.amount), usd.quotes, { [payment.token]: payment.amount });
    return paid < remaining ? paid : remaining;
  }

  pendingRefund(vault: string) {
    return this.db.prepare(selectRefunds + " WHERE status = 'pending' AND vault = ?").get(vault) as RefundRow | undefined;
  }

  pendingRefunds() {
    return this.db.prepare(selectRefunds + " WHERE status = 'pending' ORDER BY rowid").all() as unknown as RefundRow[];
  }

  queueRefund(refund: RefundRow) {
    return this.db.prepare(`INSERT OR IGNORE INTO refunds
      (tx_hash, invoice_id, recipient, amount, token, vault, envelope, unsigned_xdr, expires_at, event_id, payout_token)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(refund.txHash, refund.invoiceId, refund.to, refund.amount, refund.token, refund.vault, refund.envelope,
        refund.unsignedXdr, refund.expiresAt, refund.eventId, refund.payoutToken).changes !== 0;
  }

  finishRefund(refund: RefundRow, success: boolean, payoutAmount: string | null = null) {
    this.transaction(() => {
      const updated = this.db.prepare(`UPDATE refunds SET status = ?, payout_amount = ?, envelope = NULL,
        unsigned_xdr = NULL WHERE tx_hash = ? AND status = 'pending'`).run(success ? "succeeded" : "failed", payoutAmount, refund.txHash);
      if (!success || updated.changes === 0) return;
      const invoice = this.invoice(refund.invoiceId)!;
      const value = refund.eventId ? this.paymentValue(invoice, refund.eventId) : BigInt(refund.amount);
      const refunded = BigInt(invoice.refundedAmount) + value;
      if (refund.eventId) {
        this.db.prepare("UPDATE conversions SET status = 'skipped', reason = 'Refunded' WHERE event_id = ? AND status = 'pending'")
          .run(refund.eventId);
      }
      const status = paymentStatus(BigInt(invoice.amount), BigInt(invoice.paidAmount), refunded, invoice.expiresAt <= Date.now());
      this.db.prepare("UPDATE invoices SET refunded_amount = ?, status = ? WHERE id = ?")
        .run(refunded.toString(), status, invoice.id);
      this.enqueue({
        type: "invoice.refunded", invoiceId: invoice.id, txHash: refund.txHash,
        amount: refund.amount, token: refund.token, status,
      });
    });
  }

  private enqueue(event: Omit<WebhookEvent, "id">) {
    // The one configured webhook belongs to the default merchant. Other merchants' payments must not reach it.
    if (!this.webhooks || this.invoiceMerchant(event.invoiceId)!.id !== DEFAULT_MERCHANT) return;
    const id = randomUUID();
    this.db.prepare("INSERT INTO webhook_deliveries (id, body, next_attempt_at) VALUES (?, ?, ?)")
      .run(id, JSON.stringify({ id, ...event }), Date.now());
  }

  deliveries() {
    return this.db.prepare(`SELECT id, body, attempts FROM webhook_deliveries
      WHERE delivered_at IS NULL AND failed_at IS NULL AND next_attempt_at <= ? ORDER BY rowid LIMIT 25`)
      .all(Date.now()) as (Record<string, SQLOutputValue> & Delivery)[];
  }

  finishDelivery(delivery: Delivery, error?: string) {
    const attempts = delivery.attempts + 1;
    const now = Date.now();
    const next = now + Math.min(300_000, 5000 * 2 ** (attempts - 1));
    this.db.prepare(`UPDATE webhook_deliveries SET attempts = ?, next_attempt_at = ?, delivered_at = ?,
      failed_at = ?, last_error = ? WHERE id = ?`)
      .run(attempts, next, error ? null : now, error && attempts >= 8 ? now : null, error ?? null, delivery.id);
  }
}
