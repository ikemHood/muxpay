import type { SQLOutputValue } from "node:sqlite";
import type { CrossChainTransfer } from "@muxpay/sdk/types";
import type { Store } from "../db";
import { dropNulls } from "./rows";
import type { TransferRow } from "./rows";

/** Payments on their way from another chain. */
export class Transfers {
  constructor(private readonly store: Store) {}

  list(id: string): CrossChainTransfer[] {
    return (this.store.db.prepare(`SELECT source_domain AS sourceDomain, burn_tx AS burnTxHash, status, tx_hash AS txHash, error
      FROM crosschain_transfers WHERE invoice_id = ? ORDER BY rowid`).all(id) as (Record<string, SQLOutputValue> & CrossChainTransfer)[])
      .map(dropNulls);
  }

  countOpen() {
    return this.store.db.prepare("SELECT count(*) AS count FROM crosschain_transfers WHERE status IN ('attesting', 'delivering')")
      .get()!.count as number;
  }

  save(sourceDomain: number, burnTxHash: string, invoiceId: string) {
    const now = Date.now();
    this.store.db.prepare(`INSERT INTO crosschain_transfers (source_domain, burn_tx, invoice_id, created_at, next_attempt_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET status = 'attesting', error = NULL, attempts = 0,
      created_at = excluded.created_at, next_attempt_at = excluded.next_attempt_at WHERE status = 'failed'`)
      .run(sourceDomain, burnTxHash, invoiceId, now, now);
  }

  due() {
    return this.store.db.prepare(`SELECT source_domain AS sourceDomain, burn_tx AS burnTxHash, CAST(invoice_id AS TEXT) AS invoiceId,
      status, tx_hash AS txHash, created_at AS createdAt FROM crosschain_transfers
      WHERE status IN ('attesting', 'delivering') AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 10`)
      .all(Date.now()) as (Record<string, SQLOutputValue> & TransferRow)[];
  }

  update(row: Pick<TransferRow, "sourceDomain" | "burnTxHash" | "invoiceId">, status: CrossChainTransfer["status"], txHash: string | null = null, error: string | null = null) {
    this.store.db.prepare(`UPDATE crosschain_transfers SET status = ?, tx_hash = ?, error = ?
      WHERE source_domain = ? AND burn_tx = ? AND invoice_id = ?`)
      .run(status, txHash, error, row.sourceDomain, row.burnTxHash, row.invoiceId);
  }

  delay(row: TransferRow) {
    // Poll quickly while a payer is likely waiting, then every minute.
    this.store.db.prepare(`UPDATE crosschain_transfers SET attempts = attempts + 1,
      next_attempt_at = ? + CASE WHEN attempts < 60 THEN 3000 ELSE 60000 END
      WHERE source_domain = ? AND burn_tx = ? AND invoice_id = ?`)
      .run(Date.now(), row.sourceDomain, row.burnTxHash, row.invoiceId);
  }
}
