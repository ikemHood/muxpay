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
  /** Your own order number, from the button or the API. A customer can change it, so check it against the price. */
  reference?: string;
  /** Money that arrived after a dollar invoice expired. It is in the vault but does not count as payment. */
  latePayment?: "received" | "refunded";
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
  /** Arrived after a dollar invoice expired, so it was not credited. */
  late?: true;
}

export interface Refund {
  txHash: string;
  to: string;
  /** What left the vault. */
  amount: string;
  token: string;
  status: "pending" | "succeeded" | "failed";
  /** The payment being returned. Only on dollar invoices, which are refunded one payment at a time. */
  eventId?: string;
  /** Set when the vault's dollars are swapped back into the token the customer paid with. */
  payoutToken?: string;
  payoutAmount?: string;
  /** Only in the refund response for a merchant vault: the owner's wallet signs and submits this. */
  unsignedXdr?: string;
}

/** Whether a payment on a dollar invoice can be returned to the customer, and what that takes. */
export interface PaymentRefund {
  eventId: string;
  to: string;
  /** What the customer paid with and gets back. */
  token: string;
  /** What the vault spends. Missing when the refund is not available. */
  spend?: { token: string; amount: string };
  unavailable?: "refunded" | "processing" | "converting" | "proceeds_unknown" | "cross_chain" | "swap_disabled";
}

/** Automatic conversion of a volatile payment on a USD invoice. */
export interface Conversion {
  paymentTxHash: string;
  token: string;
  amount: string;
  status: "pending" | "succeeded" | "skipped";
  txHash?: string;
  amountOut?: string;
  outputToken?: string;
  /** Why the last attempt did not convert, for example PoolPriceDeviates. Pending conversions are retried. */
  reason?: string;
}

/** USDC burned on another chain for this invoice and delivered through Circle CCTP. */
export interface CrossChainTransfer {
  sourceDomain: number;
  burnTxHash: string;
  status: "attesting" | "delivering" | "delivered" | "failed";
  txHash?: string;
  error?: string;
}

export interface InvoiceDetail extends Invoice {
  merchantName: string;
  /** The vault this invoice must be paid into. */
  vault: string;
  /** Set when the invoice came from a product checkout. */
  productId?: string;
  conversions: Conversion[];
  crossChain: CrossChainTransfer[];
  refundableAmount: string;
  /** Only on dollar invoices. */
  paymentRefunds?: PaymentRefund[];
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
  autoConvert?: boolean;
  crossChainEnabled?: boolean;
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

export interface Merchant {
  id: string;
  /** The Stellar account that owns this merchant's vault. */
  address: string;
  name: string;
  vaultStatus: "none" | "creating" | "ready" | "failed";
  vault?: string;
  hasApiKey: boolean;
  createdAt: number;
}

export interface Product {
  id: string;
  name: string;
  description: string;
  priceUsd: string;
  archived: boolean;
  createdAt: number;
}

/** What a customer may see about a product before paying. */
export interface PublicProduct {
  id: string;
  name: string;
  description: string;
  priceUsd: string;
  merchantName: string;
}

export interface AuthChallenge {
  nonce: string;
  message: string;
}
