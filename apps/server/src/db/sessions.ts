import { randomBytes } from "node:crypto";
import type { Store } from "../db";
import { selectMerchants } from "./merchants";
import type { MerchantRow } from "./rows";

/** Wallet sign-in: challenges and sessions. */
export class Sessions {
  constructor(private readonly store: Store) {}

  signIn(address: string) {
    this.store.db.prepare("INSERT OR IGNORE INTO merchants (id, address, created_at) VALUES (?, ?, ?)")
      .run(`mer_${randomBytes(12).toString("hex")}`, address, Date.now());
    return this.store.db.prepare(selectMerchants + " WHERE address = ?").get(address) as unknown as MerchantRow;
  }

  createChallenge(nonce: string, address: string, message: string, expiresAt: number) {
    this.store.db.prepare("DELETE FROM challenges WHERE expires_at <= ?").run(Date.now());
    this.store.db.prepare("INSERT INTO challenges (nonce, address, message, expires_at) VALUES (?, ?, ?, ?)")
      .run(nonce, address, message, expiresAt);
  }

  /** Each challenge can be read once, whether or not the signature turns out to be valid. */
  takeChallenge(nonce: string) {
    const row = this.store.db.prepare("DELETE FROM challenges WHERE nonce = ? RETURNING address, message, expires_at AS expiresAt")
      .get(nonce) as { address: string; message: string; expiresAt: number } | undefined;
    return row && row.expiresAt > Date.now() ? row : undefined;
  }

  create(tokenHash: string, merchantId: string, expiresAt: number) {
    this.store.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
    this.store.db.prepare("INSERT INTO sessions (token_hash, merchant_id, expires_at) VALUES (?, ?, ?)")
      .run(tokenHash, merchantId, expiresAt);
  }

  merchant(tokenHash: string) {
    return this.store.db.prepare(selectMerchants + " WHERE id = (SELECT merchant_id FROM sessions WHERE token_hash = ? AND expires_at > ?)")
      .get(tokenHash, Date.now()) as MerchantRow | undefined;
  }

  delete(tokenHash: string) {
    this.store.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
  }
}
