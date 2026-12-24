import type { InvoiceStatus } from "@muxpay/sdk/types";

export function paymentStatus(
  amount: bigint, paid: bigint, refunded = 0n, expired = false,
): InvoiceStatus {
  if (refunded > 0n && refunded >= paid) return "refunded";
  if (paid > amount) return "overpaid";
  if (paid === amount) return "paid";
  if (expired) return "expired";
  return paid > 0n ? "partial" : "pending";
}
