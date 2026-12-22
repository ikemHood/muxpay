import { describe, expect, it } from "vitest";
import { lockedValuation } from "./quotes";
import type { LockedQuote } from "./types";

const quotes: LockedQuote[] = [
  { token: "xlm", amount: "4", decimals: 7, label: "XLM" },
  { token: "stable", amount: "2", decimals: 7, label: "mUSDC" },
];

describe("locked USD valuation", () => {
  it("combines fractions and rounds the remaining amount up for each token", () => {
    expect(lockedValuation(3n, quotes, { xlm: "1", stable: "1" })).toEqual({
      paid: 2n,
      dueQuotes: [{ ...quotes[0], amount: "1" }, { ...quotes[1], amount: "1" }],
    });
    expect(lockedValuation(3n, quotes, { xlm: "2", stable: "1" })).toEqual({ paid: 3n, dueQuotes: [] });
  });

  it("credits each full quote at invoice face value and ignores unquoted tokens", () => {
    expect(lockedValuation(3n, quotes, { xlm: "4", other: "500" })).toEqual({ paid: 3n, dueQuotes: [] });
    expect(lockedValuation(3n, quotes, { stable: "3" })).toEqual({ paid: 4n, dueQuotes: [] });
  });
});
