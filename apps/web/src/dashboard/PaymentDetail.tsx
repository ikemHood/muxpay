import type { Health, InvoiceDetail, Merchant } from "@muxpay/sdk/types";
import { api } from "../api";
import { arcExplorer, fromArc, invoiceAmount, shortAddress, shortDate, tokenAmount, txExplorer } from "../format";
import { Dialog, Spinner, Status, usePoll } from "../ui";
import { Refunds } from "./Refunds";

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
