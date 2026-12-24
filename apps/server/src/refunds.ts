import { Contract, Networks, Transaction, nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";
import { MAX_I128, prepare, scAddress, scAmount, simulate } from "@muxpay/sdk/stellar";
import type { PaymentRefund, Refund } from "@muxpay/sdk/types";
import type { Config } from "./config";
import { DEFAULT_MERCHANT } from "./db";
import type { RefundRow, Store } from "./db";

export class RefundError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 503) {
    super(message);
  }
}

interface Planned { to: string; token: string; spend: NonNullable<PaymentRefund["spend"]>; eventId: string | null }

const unavailable: Record<NonNullable<PaymentRefund["unavailable"]>, string> = {
  refunded: "This payment was already refunded",
  processing: "A refund is already processing",
  converting: "This payment is being converted. Try again in a minute",
  proceeds_unknown: "The amount this payment was converted to is not known. Withdraw and refund the customer from your wallet",
  cross_chain: "This payment came from another chain. Withdraw and refund the customer from your wallet",
  swap_disabled: "Refunds of converted payments are not configured on this server",
};

export function makeRefunds(server: rpc.Server, store: Store, config: Config) {
  const response = (refund: RefundRow): Refund => ({
    txHash: refund.txHash, to: refund.to, amount: refund.amount, token: refund.token, status: "pending",
    ...(refund.eventId && { eventId: refund.eventId }),
    ...(refund.payoutToken && { payoutToken: refund.payoutToken }),
    ...(refund.unsignedXdr && { unsignedXdr: refund.unsignedXdr }),
  });

  /** A token invoice is returned to its first payer, in full or in part. */
  function tokenRefund(id: string, requested?: string): Planned {
    const invoice = store.invoices.get(id)!;
    const remaining = BigInt(invoice.paidAmount) - BigInt(invoice.refundedAmount);
    const amount = requested === undefined ? remaining : BigInt(requested);
    if (amount <= 0n || amount > remaining || amount > MAX_I128) {
      throw new RefundError("Refund amount must fit i128 and be within the unrefunded amount", 400);
    }
    const { originalPayer: to, remaining: payerBalance } = store.refunds.balance(invoice);
    if (!to) throw new RefundError("No matching payer for this invoice", 400);
    if (amount > payerBalance) {
      throw new RefundError("Refund amount exceeds what the original payer contributed", 400);
    }
    return { to, token: invoice.token, spend: { token: invoice.token, amount: amount.toString() }, eventId: null };
  }

  /** A dollar invoice is returned one whole payment at a time, in the token that payment was made with. */
  function paymentRefund(id: string, requested?: string, eventId?: string): Planned {
    if (requested !== undefined) throw new RefundError("Dollar invoices are refunded one whole payment at a time, without an amount", 400);
    const payments = store.refunds.options(id, Boolean(config.refundSwap));
    const open = payments.filter(({ unavailable }) => unavailable !== "refunded");
    if (!open.length) throw new RefundError("There is nothing left to refund on this invoice", 400);
    if (eventId === undefined && open.length > 1) throw new RefundError("Choose which payment to refund with eventId", 400);
    const payment = eventId === undefined ? open[0] : payments.find((item) => item.eventId === eventId);
    if (!payment) throw new RefundError("This invoice has no such payment", 404);
    if (!payment.spend) throw new RefundError(unavailable[payment.unavailable!], 409);
    return { to: payment.to, token: payment.token, spend: payment.spend, eventId: payment.eventId };
  }

  /** The server signs for the built-in vault. Any other vault's owner gets a transaction to sign and submit. */
  async function queue(id: string, requested?: string, eventId?: string): Promise<Refund> {
    const merchant = store.merchants.ofInvoice(id);
    if (!store.invoices.get(id) || !merchant) throw new RefundError("Invoice not found", 404);
    const operator = merchant.id === DEFAULT_MERCHANT ? config.operator : undefined;
    if (merchant.id === DEFAULT_MERCHANT && !operator) throw new RefundError("Refunds are disabled", 503);
    const usd = Boolean(store.invoices.usd(id));
    if (!usd && eventId !== undefined) throw new RefundError("Only dollar invoices take an eventId", 400);
    const pending = store.refunds.pendingFor(merchant.vault);
    if (pending?.invoiceId === id && (usd ? requested === undefined && (eventId === undefined || eventId === pending.eventId)
      : requested === undefined || requested === pending.amount)) return response(pending);
    if (pending) throw new RefundError("A refund is already processing", 409);

    const plan = () => usd ? paymentRefund(id, requested, eventId) : tokenRefund(id, requested);
    const planned = plan();
    const { to, token, spend } = planned;
    const amount = BigInt(spend.amount);
    const swapped = spend.token !== token;
    if (usd) {
      const held = scValToNative(await simulate(server, new Contract(spend.token).call("balance", scAddress(merchant.vault)))) as bigint;
      if (held < amount) {
        throw new RefundError("Your vault no longer holds enough to refund this payment. Send the money back to your vault, or refund the customer from your wallet", 409);
      }
    }
    const source = operator?.publicKey() ?? merchant.address!;
    const invoiceId = nativeToScVal(BigInt(id), { type: "u64" });
    const operation = swapped
      ? new Contract(config.refundSwap!).call("refund", scAddress(source), scAddress(merchant.vault), scAddress(spend.token),
        scAmount(amount), scAddress(token), scAddress(to), invoiceId)
      : new Contract(merchant.vault).call("refund", scAddress(source), scAddress(token), scAddress(to), scAmount(amount), invoiceId);
    // A person needs longer to approve in their wallet than the server needs to submit.
    const transaction = await prepare(server, source, operation, operator ? 60 : 300).catch((error) => {
      if (swapped && /Error\(Contract, #[378]\)/.test(String(error))) {
        throw new RefundError("The swap price is too far from the market right now, so nothing was sent. Try again in a few minutes", 409);
      }
      throw error;
    });
    if (operator) transaction.sign(operator);
    const refund: RefundRow = {
      invoiceId: id, txHash: Buffer.from(transaction.hash()).toString("hex"), to, amount: spend.amount, token: spend.token,
      status: "pending", vault: merchant.vault, envelope: operator ? transaction.toXDR() : null,
      unsignedXdr: operator ? null : transaction.toXDR(), expiresAt: Number(transaction.timeBounds?.maxTime),
      eventId: planned.eventId, payoutToken: swapped ? token : null,
    };

    store.transaction(() => {
      // Another payment, refund or conversion may have arrived while the network was preparing this one.
      let current: Planned | undefined;
      try { current = plan(); } catch { /* No longer refundable. */ }
      if (JSON.stringify(current) !== JSON.stringify(planned) || !store.refunds.queue(refund)) {
        throw new RefundError("Invoice changed while preparing refund", 409);
      }
    });
    return response(refund);
  }

  async function reconcile(refund: RefundRow) {
    const result = await server.getTransaction(refund.txHash);
    if (result.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
      const success = result.status === rpc.Api.GetTransactionStatus.SUCCESS;
      store.refunds.finish(refund, success, success && refund.payoutToken ? String(scValToNative(result.returnValue!)) : null);
      return;
    }
    if (result.oldestLedgerCloseTime > refund.expiresAt) {
      if (refund.envelope) throw new Error(`Refund ${refund.txHash} is outside RPC history. Reconcile it before retrying.`);
      // Only the owner can sign another one, so freeing the slot cannot move money by itself.
      console.warn(`Refund ${refund.txHash} is outside RPC history. Check it before refunding again.`);
    }
    if (result.latestLedgerCloseTime > refund.expiresAt) {
      store.refunds.finish(refund, false);
      return;
    }
    if (!refund.envelope) return;
    // Reuse the signed envelope so an ambiguous network response cannot send a second refund.
    const sent = await server.sendTransaction(new Transaction(refund.envelope, Networks.TESTNET));
    if (sent.status === "ERROR") {
      console.warn(`Refund ${refund.txHash} submission rejected: ${sent.errorResult?.result.type ?? "unknown reason"}`);
    }
  }

  async function processPending() {
    let failure: unknown;
    for (const refund of store.refunds.pending()) await reconcile(refund).catch((error) => { failure = error; });
    if (failure) throw failure;
  }

  return { queue, processPending };
}
