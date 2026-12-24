import type { SQLInputValue, SQLOutputValue } from "node:sqlite";
import type { CrossChainTransfer, Invoice, Merchant, Product, Refund } from "@muxpay/sdk/types";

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
export const BATCH_SIZE = 5;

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
export interface Delivery { id: string; merchantId: string; body: string; attempts: number }

// SQLite returns null for fields the API leaves out.
export function dropNulls<T extends object>(row: T) {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as T;
}
