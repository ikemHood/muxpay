import type { LockedQuote } from "./types";

export const USD_DECIMALS = 7;

export function divideUp(numerator: bigint, denominator: bigint) {
  return (numerator + denominator - 1n) / denominator;
}

// Each quote represents one full invoice. Combine exact fractions before rounding to USD units.
export function lockedValuation(amountUsd: bigint, quotes: LockedQuote[], totals: Record<string, string>) {
  let numerator = 0n;
  let denominator = 1n;
  for (const quote of quotes) {
    const received = BigInt(totals[quote.token] ?? "0");
    if (received === 0n) continue;
    const full = BigInt(quote.amount);
    numerator = numerator * full + received * denominator;
    denominator *= full;
  }
  const remaining = denominator - numerator;
  return {
    paid: amountUsd * numerator / denominator,
    dueQuotes: remaining > 0n ? quotes.map((quote) => ({
      ...quote,
      amount: divideUp(BigInt(quote.amount) * remaining, denominator).toString(),
    })) : [],
  };
}
