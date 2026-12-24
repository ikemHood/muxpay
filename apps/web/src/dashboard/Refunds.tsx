import { useState } from "react";
import type { ReactNode } from "react";
import type { Health, InvoiceDetail, Merchant, PaymentRefund, Refund } from "@muxpay/sdk/types";
import { api, errorMessage } from "../api";
import { shortAddress, tokenAmount, tokenName, usd } from "../format";

const refundReasons: Partial<Record<NonNullable<PaymentRefund["unavailable"]>, string>> = {
  converting: "This payment is being converted. You can refund it in a minute.",
  proceeds_unknown: "We don't know how much this payment was converted to. To refund it, withdraw the money on the Balance page and send it from your wallet.",
  cross_chain: "This payment came from Arc. To refund it, withdraw the money on the Balance page and send it to the customer yourself.",
  swap_disabled: "This payment was converted to dollars. To refund it, withdraw the money on the Balance page and send it from your wallet.",
};

/** What can be refunded on an invoice: each payment on a dollar invoice, or the balance of a token one. */
export function Refunds({ invoice, ...rest }: { invoice: InvoiceDetail; merchant: Merchant; health?: Health; onSent: () => void }) {
  const settlement = rest.health?.settlement;
  if (invoice.paymentRefunds) return <>{invoice.paymentRefunds.map((payment) => {
    // A refund the merchant has not signed yet can be picked up again.
    const spend = payment.spend ?? invoice.refunds.find(({ eventId, status }) => eventId === payment.eventId && status === "pending");
    const swapped = spend && spend.token !== payment.token;
    const cost = spend && tokenAmount(spend.amount, spend.token, settlement);
    return <RefundAction key={payment.eventId} {...rest} invoice={invoice} request={{ eventId: payment.eventId }}
      label={spend && (swapped ? `${usd(spend.amount)} in ${tokenName(payment.token, settlement)}` : cost)}
      unavailable={payment.unavailable && refundReasons[payment.unavailable]}>
      {swapped ? <>This takes <b>{cost}</b> from your vault, swaps it back to {tokenName(payment.token, settlement)} at today's price
        and sends it to <b>{shortAddress(payment.to)}</b>. The customer may get slightly more or less {tokenName(payment.token, settlement)} than they paid.</>
        : <>Send <b>{cost}</b> back to <b>{shortAddress(payment.to)}</b>.</>}
    </RefundAction>;
  })}</>;

  const amount = BigInt(invoice.refundableAmount);
  const label = tokenAmount(invoice.refundableAmount, invoice.token, settlement);
  const payer = invoice.payments.find(({ token }) => token === invoice.token)?.from;
  const full = BigInt(invoice.paidAmount) - BigInt(invoice.refundedAmount);
  return <RefundAction {...rest} invoice={invoice} label={amount > 0n ? label : undefined}
    request={full > amount ? { amount: invoice.refundableAmount } : {}}>
    Send <b>{label}</b> back{payer ? <> to <b>{shortAddress(payer)}</b></> : " to the payer"}.
  </RefundAction>;
}

/** Refunds are signed by the merchant's own wallet. The server only prepares them. */
function RefundAction({ invoice, merchant, health, onSent, request, label, unavailable, children }: {
  invoice: InvoiceDetail; merchant: Merchant; health?: Health; onSent: () => void;
  request: { amount?: string; eventId?: string }; label?: string; unavailable?: string; children: ReactNode;
}) {
  const [review, setReview] = useState(false);
  const [step, setStep] = useState("");
  const [error, setError] = useState("");
  const [sent, setSent] = useState("");

  const state = invoice.refunds.find(({ txHash }) => txHash === sent)?.status;
  if (sent) return <p className="notice" role="status">
    {state === "succeeded" ? "Refund complete." : state === "failed" ? "The refund failed. No money moved." : "Refund sent. Confirming…"}
  </p>;
  if (unavailable) return <p className="hint">{unavailable}</p>;
  if (!label || !health) return null;

  async function refund() {
    setError("");
    try {
      setStep("Preparing…");
      const result = await api<Refund>(`invoices/${invoice.id}/refund`, request);
      if (result.unsignedXdr) {
        setStep("Approve it in your wallet…");
        const { signRefund } = await import("../wallet");
        await signRefund({ unsignedXdr: result.unsignedXdr, txHash: result.txHash, owner: merchant.address }, health!.rpcUrl);
      }
      setSent(result.txHash);
      onSent();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setStep("");
    }
  }

  return <div className="stack">
    {review ? <div className="review">
      <p>{children} You approve it in your wallet, and it can't be undone.</p>
      <div className="row">
        <button className="btn dark" type="button" disabled={Boolean(step)} onClick={() => void refund()}>{step || "Sign refund"}</button>
        <button className="btn ghost" type="button" disabled={Boolean(step)} onClick={() => setReview(false)}>Cancel</button>
      </div>
    </div> : <button className="btn danger" type="button" onClick={() => setReview(true)}>Refund {label}</button>}
    {error && <p className="notice" role="alert">{error}</p>}
  </div>;
}
