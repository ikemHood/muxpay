export type InvoiceStatus = "pending" | "partial" | "paid" | "overpaid" | "refunded" | "expired";

export interface Invoice {
  currency?: "USD";
  amountUsd?: string;
  quotes?: LockedQuote[];
  dueQuotes?: LockedQuote[];
  id: string;
  amount: string;
  token: string;
  description: string;
  status: InvoiceStatus;
  paidAmount: string;
  refundedAmount: string;
  createdAt: number;
  expiresAt: number;
  metadata: Record<string, unknown>;
  address: string;
  payUri: string;
}

export interface Payment {
  txHash: string;
  eventId: string;
  invoiceId: string;
  from: string;
  amount: string;
  token: string;
  ledger: number;
}

export interface Refund {
  txHash: string;
  to: string;
  amount: string;
  status: "pending" | "succeeded" | "failed";
}

export interface InvoiceDetail extends Invoice {
  refundableAmount: string;
  payments: Payment[];
  refunds: Refund[];
}

export interface Health {
  status: "ok";
  network: "testnet";
  vault: string;
  rpcUrl: string;
  acceptedTokens: string[];
  refundsEnabled: boolean;
  treasuryEnabled?: boolean;
  settlement?: string;
}

export interface WebhookEvent {
  id: string;
  type: "invoice.paid" | "invoice.partially_paid" | "invoice.overpaid" | "invoice.refunded";
  invoiceId: string;
  txHash: string;
  amount: string;
  token: string;
  status: InvoiceStatus;
}

export interface LockedQuote {
  token: string;
  amount: string;
  decimals: number;
  label: string;
}

export interface OracleReading {
  source: string;
  price: string | null;
  ageSecs: number | null;
  used: boolean;
}

export interface GuardStatus {
  asset: string;
  readings: OracleReading[];
  price: { price: string; sources: number; spreadBps: number; timestamp: number } | null;
  error?: string;
}

export interface TreasuryBalance {
  token: string;
  label: string;
  decimals: number;
  asset?: string;
  amount: string;
  valueUsd: string | null;
}

export interface TreasuryBalances {
  settlement: string;
  balances: TreasuryBalance[];
}

export interface SweepPreview {
  fairOut: string;
  minOut: string;
  poolOut: string;
  poolDeviationBps: number;
  ok: boolean;
}

export interface SweepResult {
  settlement: TreasuryBalance;
  decision?: SweepPreview;
  reason?: string;
  txHash?: string;
}
