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
      store.finishConversion(row.eventId, String(scValToNative(result.returnValue!)), settlement);
    } else if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
      store.retryConversion(row, "SweepFailed");
    } else if (result.oldestLedgerCloseTime > row.expiresAt!) {
      // It may have succeeded. Converting again could sell someone else's deposit.
      store.skipConversion(row.eventId, "OutsideRpcHistory");
    } else if (result.latestLedgerCloseTime > row.expiresAt!) {
      store.retryConversion(row, "SweepFailed");
    }
  }

  return async function processPending() {
    const row = store.nextConversion();
    if (!row) return;
    if (row.txHash) return settle(row);
    const balance = await treasury.balance(row.vault, row.token);
    if (balance < BigInt(row.amount)) return store.skipConversion(row.eventId, "ConvertedManually");
    // Some of the money was withdrawn. Withdrawals take the oldest deposits first, so later customers' money stays theirs.
    if (balance < BigInt(row.amount) + store.laterDeposits(row)) {
      // Look twice: this node may not have seen the newest deposit yet.
      return row.attempts ? store.skipConversion(row.eventId, "ConvertedManually") : store.retryConversion(row, "BalanceShort");
    }
    let signed: ConversionRow | undefined;
    try {
      const { reason } = await treasury.sweep(row.vault, row.token, row.amount, "demo", false, (txHash, expiresAt) => {
        store.signConversion(row.eventId, txHash, expiresAt);
        signed = { ...row, txHash, expiresAt };
      });
      if (signed) await settle(signed);
      else store.retryConversion(row, reason ?? "SweepFailed");
    } catch (error) {
      if (error instanceof TreasuryError && error.status === 409) return;
      if (!signed) store.retryConversion(row, "Unavailable");
      throw error;
    }
  };
}
