import type { Store } from "../db";
import type { SavedCursor } from "./rows";

// Soroban RPC cursors start with a TOID, whose upper 32 bits are the ledger.
export function cursorLedger(token: string) {
  const toid = /^(\d+)-/.exec(token)?.[1];
  return toid === undefined ? Infinity : Number(BigInt(toid) >> 32n);
}

/** How far the event watcher has read, for each batch of vaults. */
export class Cursors {
  constructor(private readonly store: Store) {}

  get(batch = 0) {
    return this.store.db.prepare("SELECT ledger, token FROM cursors WHERE batch = ?").get(batch) as SavedCursor | undefined;
  }

  /** `vaults` is how many vaults the poll covered. If more have joined since, the cursor must not move. */
  save(cursor: SavedCursor, batch = 0, vaults?: number) {
    if (vaults !== undefined && this.batchSize(batch) !== vaults) return;
    this.store.db.prepare(`INSERT INTO cursors (batch, ledger, token) VALUES (?, ?, ?)
      ON CONFLICT (batch) DO UPDATE SET ledger = excluded.ledger, token = excluded.token`)
      .run(batch, cursor.ledger, cursor.token);
  }

  private batchSize(batch: number) {
    return this.store.db.prepare("SELECT count(*) AS count FROM merchants WHERE batch = ?").get(batch)!.count as number;
  }

  batches() {
    const batches = new Map<number, string[]>();
    for (const row of this.store.db.prepare("SELECT batch, vault FROM merchants WHERE batch IS NOT NULL ORDER BY batch, rowid").all()) {
      const batch = row.batch as number;
      batches.set(batch, [...batches.get(batch) ?? [], row.vault as string]);
    }
    return [...batches].map(([batch, vaults]) => ({ batch, vaults }));
  }
}
