import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Health, Invoice, InvoiceDetail, Merchant, PaymentRefund, Refund } from "@muxpay/sdk/types";
import { api, errorMessage } from "../api";
import {
  arcExplorer, fromArc, invoiceAmount, paidWith, shortAddress, shortDate, tokenAmount, tokenName, txExplorer, usd,
} from "../format";
import { Dialog, Spinner, Status, usePoll } from "../ui";
import type { Data } from "./Dashboard";

const PAGE = 20;

/** Late payments count for nothing on the invoice, but the money is in the vault. */
const received = (invoice: Invoice) => invoice.paidAmount !== "0" || Boolean(invoice.latePayment);

/** The list has no payment details, so fetch them for paid rows and again when a row changes. */
function useDetails(invoices: Invoice[], changes: unknown[]) {
  const [details, setDetails] = useState<Record<string, InvoiceDetail>>({});
  const fetched = useRef<Record<string, string>>({});
  useEffect(() => {
    for (const invoice of invoices) {
      if (!received(invoice)) continue;
      const state = `${invoice.status}:${invoice.paidAmount}:${invoice.refundedAmount}:${invoice.latePayment}`;
      const converting = details[invoice.id]?.conversions.some(({ status }) => status === "pending");
      if (fetched.current[invoice.id] === state && !converting) continue;
      fetched.current[invoice.id] = state;
      api<InvoiceDetail>(`invoices/${invoice.id}`).then(
        (detail) => setDetails((last) => ({ ...last, [invoice.id]: detail })),
        () => { delete fetched.current[invoice.id]; },
      );
    }
  }, changes);
  return details;
}

function converted({ conversions }: InvoiceDetail) {
  if (conversions.some(({ status }) => status === "pending")) return "Converting…";
  const total = conversions.reduce((sum, { amountOut }) => sum + BigInt(amountOut ?? "0"), 0n);
  return total ? usd(total) : "—";
}

export function Payments({ merchant, health, invoices }: Data) {
  const [all, setAll] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [open, setOpen] = useState("");
  const matching = (invoices ?? []).filter((invoice) => all || received(invoice));
  const rows = matching.slice(0, limit);
  const details = useDetails(rows, [invoices, all, limit]);

  return <div className="stack page">
    <div className="row between">
      <h1>Payments</h1>
      <label className="toggle"><input type="checkbox" checked={all} onChange={(event) => setAll(event.target.checked)} />Show unpaid checkouts</label>
    </div>
    {!invoices ? <Spinner label="Loading payments…" /> : !rows.length ? <div className="card empty">
      <h2>No payments yet</h2>
      <p>When a customer pays through your button, the order appears here.</p>
    </div> : <div className="card table-card">
      <table>
        <thead><tr>
          <th scope="col">Order</th><th scope="col">Amount</th><th scope="col">Paid with</th>
          <th scope="col">Status</th><th scope="col">Converted</th>
        </tr></thead>
        <tbody>{rows.map((invoice) => {
          const detail = details[invoice.id];
          const unpaid = !received(invoice);
          return <tr key={invoice.id} onClick={() => setOpen(invoice.id)}>
            <th scope="row">
              <button type="button" aria-haspopup="dialog">{invoice.description || "Order"}</button>
              <small>{invoice.reference && <>{invoice.reference} · </>}{shortDate(invoice.createdAt)}</small>
            </th>
            <td data-label="Amount">{invoiceAmount(invoice, invoice.amount, health?.settlement)}</td>
            <td data-label="Paid with">{unpaid ? "—" : detail ? paidWith(detail, health?.settlement) : "…"}</td>
            <td data-label="Status"><Status status={invoice.status} late={invoice.latePayment} /></td>
            <td data-label="Converted">{unpaid ? "—" : detail ? converted(detail) : "…"}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
    {matching.length > limit && <button className="btn ghost" type="button" onClick={() => setLimit(limit + PAGE)}>Show more</button>}
    {open && <PaymentDetail id={open} merchant={merchant} health={health} onClose={() => setOpen("")} />}
  </div>;
}

const conversionReasons: Record<string, string> = {
  PoolPriceDeviates: "the pool price is too far from the market",
  PriceGuardRejected: "the price sources don't agree or are out of date",
  BalanceShort: "your vault holds less than your customers paid in",
  RouterRejected: "the pool could not quote a price",
};

export function PaymentDetail({ id, merchant, health, onClose }: {
  id: string; merchant: Merchant; health?: Health; onClose: () => void;
}) {
  const order = usePoll(() => api<InvoiceDetail>(`invoices/${id}`), 3000, id);
  const invoice = order.data;
  const settlement = health?.settlement;
  return <Dialog side title={invoice?.description || "Order"} onClose={onClose}>
    {!invoice ? <>{order.error ? <p className="notice" role="alert">{order.error}</p> : <Spinner label="Loading order…" />}</> : <>
      <div className="row"><Status status={invoice.status} late={invoice.latePayment} /><span className="muted">{shortDate(invoice.createdAt)}</span></div>
      {invoice.latePayment === "received" && <p className="notice" role="status">{invoice.status === "expired"
        ? "This customer paid after the checkout expired, when the price was no longer held, so the order isn't marked as paid. The money is in your vault. Refund it, or keep it and ship the order."
        : "An extra payment arrived after this checkout expired. It isn't counted below, but the money is in your vault."}</p>}
      <dl className="facts">
        {invoice.reference && <div><dt>Your reference</dt><dd>{invoice.reference}</dd></div>}
        <div><dt>Order amount</dt><dd>{invoiceAmount(invoice, invoice.amount, settlement)}</dd></div>
        <div><dt>Received</dt><dd>{invoiceAmount(invoice, invoice.paidAmount, settlement)}</dd></div>
        <div><dt>Refunded</dt><dd>{invoiceAmount(invoice, invoice.refundedAmount, settlement)}</dd></div>
      </dl>

      <h3>Payments</h3>
      {invoice.payments.length ? <ul className="events">{invoice.payments.map((payment) => <li key={`${payment.txHash}:${payment.eventId}`}>
        <div className="row between">
          <b>{tokenAmount(payment.amount, payment.token, settlement)}</b>
          <span className="muted">{fromArc(invoice, payment.txHash) ? "From Arc, through Circle" : `From ${shortAddress(payment.from)}`}</span>
        </div>
        {payment.late && <p className="hint">Arrived after the checkout expired.</p>}
        {invoice.conversions.filter(({ paymentTxHash }) => paymentTxHash === payment.txHash).map((conversion, index) =>
          <p key={index} className="hint">
            {conversion.status === "succeeded" && conversion.amountOut && conversion.outputToken
              ? <>Converted to {tokenAmount(conversion.amountOut, conversion.outputToken, settlement)}. <a href={txExplorer + conversion.txHash} target="_blank" rel="noreferrer">View conversion</a></>
              : conversion.status === "skipped"
                ? conversion.reason === "ConvertedManually" ? "Converted or withdrawn by hand from your balance."
                  : conversion.reason === "Refunded" ? "Refunded before it was converted." : "Check this conversion on the explorer."
                : conversion.reason ? `Waiting to convert: ${conversionReasons[conversion.reason] ?? "the last attempt failed"}. Trying again automatically.`
                : "Converting to dollars…"}
          </p>)}
        <a href={txExplorer + payment.txHash} target="_blank" rel="noreferrer">View on explorer</a>
      </li>)}</ul> : <p className="muted">No payments yet.</p>}

      {invoice.crossChain.length > 0 && <>
        <h3>Transfers from Arc</h3>
        <ul className="events">{invoice.crossChain.map((transfer) => <li key={transfer.burnTxHash}>
          <span>{{ attesting: "Waiting for Circle", delivering: "Arriving", delivered: "Arrived", failed: "Failed" }[transfer.status]}
            {transfer.error && `: ${transfer.error}`}</span>
          <a href={arcExplorer + transfer.burnTxHash} target="_blank" rel="noreferrer">View on Arc</a>
        </li>)}</ul>
      </>}

      {invoice.refunds.length > 0 && <>
        <h3>Refunds</h3>
        <ul className="events">{invoice.refunds.map((refund) => <li key={refund.txHash}>
          <span><b>{refund.payoutToken && refund.payoutAmount ? tokenAmount(refund.payoutAmount, refund.payoutToken, settlement)
            : tokenAmount(refund.amount, refund.token, settlement)}</b> to {shortAddress(refund.to)} · {refund.status}</span>
          {refund.status === "succeeded" && <a href={txExplorer + refund.txHash} target="_blank" rel="noreferrer">View refund</a>}
        </li>)}</ul>
      </>}

      <Refunds invoice={invoice} merchant={merchant} health={health} onSent={order.reload} />
      {order.error && <p className="notice" role="status">{order.error}</p>}

      <details className="ids">
        <summary>Order details</summary>
        <dl>
          <dt>Invoice ID</dt><dd><code>{invoice.id}</code></dd>
          <dt>Payment address</dt><dd><code>{invoice.address}</code></dd>
          <dt>Vault</dt><dd><code>{invoice.vault}</code></dd>
          {invoice.productId && <><dt>Product ID</dt><dd><code>{invoice.productId}</code></dd></>}
        </dl>
        <a href={`/pay/${invoice.id}`} target="_blank" rel="noreferrer">Open the checkout</a>
      </details>
    </>}
  </Dialog>;
}

const refundReasons: Partial<Record<NonNullable<PaymentRefund["unavailable"]>, string>> = {
  converting: "This payment is being converted. You can refund it in a minute.",
  proceeds_unknown: "We don't know how much this payment was converted to. To refund it, withdraw the money on the Balance page and send it from your wallet.",
  cross_chain: "This payment came from Arc. To refund it, withdraw the money on the Balance page and send it to the customer yourself.",
  swap_disabled: "This payment was converted to dollars. To refund it, withdraw the money on the Balance page and send it from your wallet.",
};

function Refunds({ invoice, ...rest }: { invoice: InvoiceDetail; merchant: Merchant; health?: Health; onSent: () => void }) {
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
