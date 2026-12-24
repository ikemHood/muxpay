import { useEffect, useRef, useState } from "react";
import type { Invoice, InvoiceDetail } from "@muxpay/sdk/types";
import { api } from "../api";
import { invoiceAmount, paidWith, shortDate, usd } from "../format";
import { Spinner, Status } from "../ui";
import type { Data } from "./Dashboard";
import { PaymentDetail } from "./PaymentDetail";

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
