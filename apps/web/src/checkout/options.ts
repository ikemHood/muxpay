import { USDC } from "@muxpay/sdk/network";
import type { Health, InvoiceDetail, LockedQuote } from "@muxpay/sdk/types";
import { decimalAmount } from "../format";
import { storage } from "../storage";

/** The tokens a customer can pay with, USDC first. */
export function payableQuotes(invoice: InvoiceDetail, health: Health) {
  // mUSDC stands in for USDC inside the treasury. Payers use real testnet assets.
  const dueQuotes = invoice.dueQuotes ?? [];
  const payable = dueQuotes.filter(({ token }) => token !== health.settlement);
  return [...(payable.length ? payable : dueQuotes)].sort((a, b) => Number(b.token === USDC) - Number(a.token === USDC));
}

/** This browser's own transfer from Arc, and whether any transfer already settles how the order is paid. */
export function arcTransfer(invoice: InvoiceDetail) {
  // Anyone can report a transfer, so only this browser's own payment or one Circle confirmed locks the choice.
  const ownBurn = storage.get(`muxpay:burn:${invoice.id}`);
  const sent = Boolean(invoice.crossChain.some(({ burnTxHash, status }) =>
    status === "delivering" || status === "delivered" || (burnTxHash === ownBurn && status === "attesting")) ||
    (ownBurn && !invoice.crossChain.some(({ burnTxHash }) => burnTxHash === ownBurn)));
  return { ownBurn, sent };
}

export const quoteName = ({ token, label }: LockedQuote) => token === USDC ? "USDC" : label;

// Dollars are written with at least two decimals.
function units(value: string, decimals: number, dollars: boolean) {
  const text = decimalAmount(value, decimals);
  return !dollars ? text : text.includes(".") ? text.replace(/\.(\d)$/, ".$10") : `${text}.00`;
}

export const quoted = (quote: LockedQuote) =>
  `${units(quote.amount, quote.decimals, quote.token === USDC)} ${quoteName(quote)}`;

/** Arc's USDC has six decimals, one fewer than on Stellar, so the amount is rounded up. */
export const arcAmount = (quote: LockedQuote) => units(((BigInt(quote.amount) + 9n) / 10n).toString(), 6, true);

export function countdown(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)} h ${Math.floor(seconds % 3600 / 60)} min`;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
