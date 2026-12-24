import { rpc, scValToNative } from "@stellar/stellar-sdk";
import type { ConversionRow, Store } from "./db";
import { TreasuryError } from "./treasury";
import type { makeTreasury } from "./treasury";

type Treasury = Pick<NonNullable<ReturnType<typeof makeTreasury>>, "sweep" | "balance">;

/** Converts volatile payments on USD invoices one at a time, waiting whenever the price guard refuses. */
export function makeConversions(server: rpc.Server, store: Store, treasury: Treasury, settlement: string) {
  async function settle(row: ConversionRow) {
    const result = await server.getTransaction(row.txHash!);
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      store.conversions.finish(row.eventId, String(scValToNative(result.returnValue!)), settlement);
    } else if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
      store.conversions.retry(row, "SweepFailed");
    } else if (result.oldestLedgerCloseTime > row.expiresAt!) {
      // It may have succeeded. Converting again could sell someone else's deposit.
      store.conversions.skip(row.eventId, "OutsideRpcHistory");
    } else if (result.latestLedgerCloseTime > row.expiresAt!) {
      store.conversions.retry(row, "SweepFailed");
    }
  }

  return async function processPending() {
    const row = store.conversions.next();
    if (!row) return;
    if (row.txHash) return settle(row);
    const balance = await treasury.balance(row.vault, row.token);
    if (balance < BigInt(row.amount)) return store.conversions.skip(row.eventId, "ConvertedManually");
    // Some of the money was withdrawn. Withdrawals take the oldest deposits first, so later customers' money stays theirs.
    if (balance < BigInt(row.amount) + store.conversions.laterDeposits(row)) {
      // Look twice: this node may not have seen the newest deposit yet.
      return row.attempts ? store.conversions.skip(row.eventId, "ConvertedManually") : store.conversions.retry(row, "BalanceShort");
    }
    let signed: ConversionRow | undefined;
    try {
      const { reason } = await treasury.sweep(row.vault, row.token, row.amount, "demo", false, (txHash, expiresAt) => {
        store.conversions.sign(row.eventId, txHash, expiresAt);
        signed = { ...row, txHash, expiresAt };
      });
      if (signed) await settle(signed);
      else store.conversions.retry(row, reason ?? "SweepFailed");
    } catch (error) {
      if (error instanceof TreasuryError && error.status === 409) return;
      if (!signed) store.conversions.retry(row, "Unavailable");
      throw error;
    }
  };
}
