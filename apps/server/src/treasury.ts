import { Contract, scValToNative } from "@stellar/stellar-sdk";
import type { rpc } from "@stellar/stellar-sdk";
import {
  isTokenAmount, MAX_I128, prepare, scAddress, scAmount, scPath, scSymbol, scU32, simulate,
  SimulationError, submit, USDC, XLM,
} from "@muxpay/sdk/stellar";
import { USD_DECIMALS } from "@muxpay/sdk/quotes";
import type { GuardStatus, LockedQuote, SweepPreview, SweepResult, TreasuryBalance } from "@muxpay/sdk/types";
import type { Config } from "./config";

export class TreasuryError extends Error {
  constructor(message: string, readonly status: 400 | 409 | 503) { super(message); }
}

const guardErrors: Record<number, string> = {
  1: "NotEnoughSources", 2: "SpreadTooWide", 3: "UnknownAsset", 4: "BadPrice",
};
const vaultErrors: Record<number, string> = {
  1: "InvalidAmount", 4: "MissingConfig", 5: "InvalidPath", 7: "PriceGuardRejected",
  8: "RouterRejected", 9: "PoolPriceDeviates",
};

function contractError(error: unknown, names: Record<number, string>) {
  if (!(error instanceof SimulationError)) return undefined;
  const code = /Error\(Contract, #(\d+)\)/.exec(error.message);
  return code ? names[Number(code[1])] : undefined;
}

export function makeTreasury(server: rpc.Server, config: Config, pendingRefund: () => boolean) {
  const options = config.treasury;
  if (!options) return undefined;
  const guard = new Contract(options.guard);
  const read = (operation: Parameters<typeof simulate>[1]) =>
    simulate(server, operation, config.operator?.publicKey()).then(scValToNative);

  const quote = async (from: string, to: string, amount: bigint, fromDecimals: number, toDecimals: number, roundUp = false) =>
    await read(guard.call(roundUp ? "quote_ceil" : "quote", scSymbol(from), scSymbol(to), scAmount(amount),
      scU32(fromDecimals), scU32(toDecimals))) as bigint;

  async function guardStatus(asset: string): Promise<GuardStatus> {
    const readings = read(guard.call("readings", scSymbol(asset))) as Promise<{
      source: string; price: bigint | null; age_secs: bigint | null; used: boolean;
    }[]>;
    const price = read(guard.call("price", scSymbol(asset))) as Promise<{
      price: bigint; sources: number; spread_bps: number; timestamp: bigint;
    }>;
    const [samples, decision] = await Promise.allSettled([readings, price]);
    if (samples.status === "rejected" && contractError(samples.reason, guardErrors) !== "UnknownAsset") throw samples.reason;
    const result: GuardStatus = {
      asset,
      readings: samples.status === "fulfilled" ? samples.value.map((sample) => ({
        source: sample.source, price: sample.price?.toString() ?? null,
        ageSecs: sample.age_secs === null ? null : Number(sample.age_secs), used: sample.used,
      })) : [],
      price: null,
    };
    if (decision.status === "fulfilled") {
      const { price, sources, spread_bps, timestamp } = decision.value;
      result.price = { price: price.toString(), sources, spreadBps: spread_bps, timestamp: Number(timestamp) };
    } else {
      result.error = contractError(decision.reason, guardErrors);
      if (!result.error) throw decision.reason;
    }
    return result;
  }

  function tokenInfo(token: string) {
    if (token === XLM) return { label: "XLM", asset: "XLM" };
    if (token === USDC) return { label: "Circle USDC", asset: "USDC" };
    if (token === options?.settlement) return { label: "mUSDC", asset: "USDC" };
    const asset = options?.tokenKeys[token];
    return { label: asset || `${token.slice(0, 6)}…${token.slice(-4)}`, asset };
  }

  const decimals = async (token: string) => await read(new Contract(token).call("decimals")) as number;
  const balance = async (vault: string, token: string) =>
    await read(new Contract(token).call("balance", scAddress(vault))) as bigint;

  async function balanceInfo(vault: string, token: string, includeValue = true): Promise<TreasuryBalance> {
    const [places, amount] = await Promise.all([decimals(token), balance(vault, token)]);
    const info = tokenInfo(token);
    let valueUsd: string | null = null;
    if (includeValue && info.asset) {
      valueUsd = amount === 0n ? "0" :
        await quote(info.asset, "USD", amount, places, USD_DECIMALS).then(String, (error) => {
          if (contractError(error, guardErrors)) return null;
          throw error;
        });
    }
    return { token, ...info, decimals: places, amount: amount.toString(), valueUsd };
  }

  async function lockQuotes(amount: string): Promise<LockedQuote[]> {
    const byAssetAndDecimals = new Map<string, Promise<bigint>>();
    return Promise.all(config.acceptedTokens.map(async (token) => {
      const { asset, label } = tokenInfo(token);
      if (!asset) throw new TreasuryError(`No guard feed configured for ${label}`, 503);
      const places = await decimals(token);
      try {
        const key = `${asset}:${places}`;
        let locked = byAssetAndDecimals.get(key);
        if (!locked) {
          locked = quote("USD", asset, BigInt(amount), USD_DECIMALS, places, true);
          byAssetAndDecimals.set(key, locked);
        }
        const exact = await locked;
        // People read and type these, so amounts of 1 or more round up to three decimals.
        const step = exact >= 10n ** BigInt(places) && places > 3 ? 10n ** BigInt(places - 3) : 1n;
        const payable = (exact + step - 1n) / step * step;
        if (payable <= 0n || payable > MAX_I128) throw new TreasuryError("Quote exceeds token amount limits", 400);
        return { token, label, decimals: places, amount: payable.toString() };
      } catch (error) {
        const reason = contractError(error, guardErrors);
        if (reason) throw new TreasuryError(`Price guard rejected ${label}: ${reason}`, 503);
        throw error;
      }
    }));
  }

  let submitting = false;
  async function sweep(vaultId: string, token: string, amount: string | undefined, route: "demo" | "soroswap-usdc", previewOnly = false,
    onSigned?: (txHash: string, expiresAt: number) => void): Promise<SweepResult> {
    if (!config.acceptedTokens.includes(token)) throw new TreasuryError("Token is not accepted", 400);
    const output = route === "demo" ? options!.settlement : USDC;
    if (token === output) throw new TreasuryError("Input and output token must differ", 400);
    const vault = new Contract(vaultId);
    const settlement = await balanceInfo(vaultId, output, false);
    const requested = amount ?? (await balance(vaultId, token)).toString();
    if (!isTokenAmount(requested)) throw new TreasuryError("Set a positive amount or fund the vault first", 400);
    const args = [scAddress(token), scAmount(BigInt(requested)), scPath([token, output])] as const;
    let decision: SweepPreview;
    try {
      const value = await read(vault.call("guard_check", ...args)) as {
        fair_out: bigint; min_out: bigint; pool_out: bigint; pool_deviation_bps: number; ok: boolean;
      };
      decision = { fairOut: value.fair_out.toString(), minOut: value.min_out.toString(), poolOut: value.pool_out.toString(),
        poolDeviationBps: value.pool_deviation_bps, ok: value.ok };
    } catch (error) {
      const reason = contractError(error, vaultErrors);
      if (reason) return { settlement, reason };
      throw error;
    }
    if (!decision.ok) return { settlement, decision, reason: "PoolPriceDeviates" };
    if (previewOnly) return { settlement, decision };
    if (route === "soroswap-usdc") return { settlement, decision, reason: "RoutePreviewOnly" };
    const operator = config.operator;
    if (!operator) throw new TreasuryError("Sweep signing is disabled", 503);
    if (submitting || pendingRefund()) throw new TreasuryError("An operator transaction is in progress", 409);
    submitting = true;
    try {
      const tx = await prepare(server, operator.publicKey(), vault.call("sweep", scAddress(operator.publicKey()), ...args));
      tx.sign(operator);
      onSigned?.(Buffer.from(tx.hash()).toString("hex"), Number(tx.timeBounds?.maxTime));
      const { txHash } = await submit(server, tx);
      return { settlement, decision, txHash };
    } catch (error) {
      // The vault rechecks prices and balances using the ledger at execution time.
      console.error("Sweep transaction failed", error);
      return { settlement, decision, reason: "SweepFailed" };
    } finally {
      submitting = false;
    }
  }

  return {
    guardStatus, lockQuotes, sweep, balance, isSubmitting: () => submitting,
    balances: async (vault: string) => ({
      settlement: options.settlement,
      balances: await Promise.all([...new Set([...config.acceptedTokens, options.settlement])]
        .map((token) => balanceInfo(vault, token))),
    }),
  };
}
