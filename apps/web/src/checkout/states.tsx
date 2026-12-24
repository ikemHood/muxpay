import type { Health, InvoiceDetail } from "@muxpay/sdk/types";
import { invoiceAmount, tokenAmount, txExplorer } from "../format";
import { Shell } from "./Shell";

export function Paid({ invoice, title, price, onDone }: {
  invoice: InvoiceDetail; title: string; price: string; onDone?: () => void;
}) {
  const hash = invoice.payments.filter((payment) => !payment.late).at(-1)?.txHash;
  return <Shell merchant={invoice.merchantName} title={title}>
    <div className="paid-state" role="status">
      <svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="30" /><path d="m19 33 9 9 18-19" /></svg>
      <strong>Paid</strong>
      <p>{price} to {invoice.merchantName}</p>
      {hash && <a href={txExplorer + hash} target="_blank" rel="noreferrer">View the payment</a>}
    </div>
    {onDone && <button className="btn dark big" type="button" onClick={onDone}>Done</button>}
  </Shell>;
}

/** What the customer needs to know about an order that is refunded, late, expired or partly paid. */
export function OrderNotices({ invoice, health, due, canPay, paying, onRestart }: {
  invoice: InvoiceDetail; health: Health; due: string; canPay: boolean;
  /** A payment from this browser is on its way. */
  paying: boolean; onRestart?: () => void;
}) {
  const late = invoice.payments.filter((payment) => payment.late);
  const lateTotal = late.map(({ amount, token }) => tokenAmount(amount, token, health.settlement)).join(" and ");

  return <>
    {invoice.status === "refunded" && <p className="notice" role="status">This order was refunded.</p>}
    {late.length > 0 && invoice.status !== "refunded" && <div className="stack" role="status">
      <p className="notice">{invoice.latePayment === "refunded"
        ? `Your payment of ${lateTotal} arrived after this checkout expired, and ${invoice.merchantName} sent it back.`
        : `We received ${lateTotal}, but after this checkout expired, so the order isn't paid. Don't pay again. Contact ${invoice.merchantName} to get your money back.`}</p>
      <a href={txExplorer + late.at(-1)!.txHash} target="_blank" rel="noreferrer">View the payment</a>
      {onRestart && <button className="btn ghost" type="button" onClick={onRestart}>Start a new checkout</button>}
    </div>}
    {!canPay && !late.length && !paying && invoice.status !== "refunded" && <div className="stack" role="status">
      <p className="notice">{invoice.paidAmount !== "0"
        ? `This checkout expired with ${invoiceAmount(invoice, invoice.paidAmount, health.settlement)} received. Contact ${invoice.merchantName} about it.`
        : "This checkout expired. If you already sent a payment, don't pay again. It will show here once it arrives."}</p>
      {onRestart && invoice.paidAmount === "0" && <button className="btn primary big" type="button" onClick={onRestart}>Start again</button>}
    </div>}
    {canPay && invoice.paidAmount !== "0" && <p className="notice" role="status">
      Received {invoiceAmount(invoice, invoice.paidAmount, health.settlement)}. {invoiceAmount(invoice, due, health.settlement)} left to pay.</p>}
  </>;
}
