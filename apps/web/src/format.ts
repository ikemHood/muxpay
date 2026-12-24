import { ARC_DOMAIN } from "@muxpay/sdk/cctp";
import { USDC, XLM } from "@muxpay/sdk/network";
import type { Invoice, InvoiceDetail } from "@muxpay/sdk/types";

export const txExplorer = "https://stellar.expert/explorer/testnet/tx/";
export const arcExplorer = "https://explorer.testnet.arc.io/tx/";

export function decimalAmount(amount: string, decimals: number) {
  const units = BigInt(amount);
  const scale = 10n ** BigInt(decimals);
  const fraction = decimals ? String(units % scale).padStart(decimals, "0").replace(/0+$/, "") : "";
  return `${(units / scale).toLocaleString("en-US")}${fraction ? `.${fraction}` : ""}`;
}

/** Rounded down to at most `places` decimals, for summaries. */
export function shortAmount(amount: string, decimals = 7, places = 2) {
  const drop = 10n ** BigInt(Math.max(decimals - places, 0));
  return decimalAmount(String(BigInt(amount) / drop * drop), decimals);
}

export function usd(amount: string | bigint) {
  const [whole, fraction = ""] = shortAmount(String(amount)).split(".");
  return `$${whole}.${fraction.padEnd(2, "0")}`;
}

// XLM, Circle USDC and mUSDC all use seven decimal places.
export function tokenName(token: string, settlement?: string) {
  if (token === XLM) return "XLM";
  if (token === USDC) return "USDC";
  if (token === settlement) return "Dollars (mUSDC)";
  return "Other token";
}

export function tokenAmount(amount: string, token: string, settlement?: string) {
  if (token !== XLM && token !== USDC && token !== settlement) return `${amount} base units`;
  return `${decimalAmount(amount, 7)} ${tokenName(token, settlement)}`;
}

export function invoiceAmount(invoice: Invoice, amount = invoice.amount, settlement?: string) {
  return invoice.currency === "USD" ? usd(amount) : tokenAmount(amount, invoice.token, settlement);
}

export function fromArc(invoice: InvoiceDetail, txHash: string) {
  return invoice.crossChain.some((transfer) => transfer.txHash === txHash && transfer.sourceDomain === ARC_DOMAIN);
}

export function paidWith(invoice: InvoiceDetail, settlement?: string) {
  return [...new Set(invoice.payments.map((payment) => fromArc(invoice, payment.txHash)
    ? "USDC from Arc" : tokenName(payment.token, settlement)))].join(", ");
}

export const shortAddress = (value: string) => `${value.slice(0, 4)}…${value.slice(-4)}`;

export const shortDate = (time: number) =>
  new Date(time).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
