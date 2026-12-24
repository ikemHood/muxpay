import { randomBytes } from "node:crypto";
import type { Store } from "../db";
import { cursorLedger } from "./cursors";
import { BATCH_SIZE } from "./rows";
import type { VaultJob } from "./rows";

/** The queue of vaults waiting to be deployed for new merchants. */
export class Vaults {
  constructor(private readonly store: Store) {}

  /** Queues vault creation, unless too many were requested in the last hour. */
  request(id: string, perHour: number) {
    return this.store.transaction(() => {
      const now = Date.now();
      const recent = this.store.db.prepare("SELECT count(*) AS count FROM merchants WHERE requested_at > ?")
        .get(now - 3_600_000)!.count as number;
      if (recent >= perHour) return false;
      // The salt never changes, so a merchant can only ever get one vault address.
      this.store.db.prepare(`UPDATE merchants SET vault_status = 'creating', salt = coalesce(salt, ?), requested_at = ?,
        attempts = 0, deploy_tx = NULL, deploy_expires = NULL WHERE id = ? AND vault_status IN ('none', 'failed')`)
        .run(randomBytes(32).toString("hex"), now, id);
      return true;
    });
  }

  next() {
    return this.store.db.prepare(`SELECT id, address, salt, attempts, since_ledger AS sinceLedger, deploy_tx AS deployTx,
      deploy_expires AS deployExpires FROM merchants WHERE vault_status = 'creating' ORDER BY requested_at, rowid LIMIT 1`)
      .get() as VaultJob | undefined;
  }

  countAttempt(id: string) {
    this.store.db.prepare("UPDATE merchants SET attempts = attempts + 1 WHERE id = ?").run(id);
  }

  /** Saved before the transaction is sent. `ledger` is from before the vault could exist. */
  recordDeploy(id: string, txHash: string, expiresAt: number, ledger: number) {
    this.store.db.prepare(`UPDATE merchants SET deploy_tx = ?, deploy_expires = ?, since_ledger = coalesce(since_ledger, ?)
      WHERE id = ?`).run(txHash, expiresAt, ledger, id);
  }

  fail(id: string) {
    this.store.db.prepare("UPDATE merchants SET vault_status = 'failed' WHERE id = ?").run(id);
  }

  /** Marks the vault ready and starts watching it, rewinding its batch so that no payment to it is skipped. */
  ready(id: string, vault: string, since: number) {
    this.store.transaction(() => {
      const watched = this.store.db.prepare("SELECT count(*) AS count FROM merchants WHERE batch IS NOT NULL").get()!.count as number;
      const batch = Math.floor(watched / BATCH_SIZE);
      const updated = this.store.db.prepare(`UPDATE merchants SET vault = ?, vault_status = 'ready', batch = ?
        WHERE id = ? AND vault_status = 'creating'`).run(vault, batch, id);
      if (updated.changes === 0) return;
      const cursor = this.store.cursors.get(batch);
      const position = !cursor ? Infinity : cursor.token ? cursorLedger(cursor.token) : cursor.ledger;
      if (position > since) this.store.cursors.save({ ledger: since, token: null }, batch);
    });
  }
}
