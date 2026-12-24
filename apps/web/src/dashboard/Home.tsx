import { useState } from "react";
import { invoiceAmount, shortDate, usd } from "../format";
import { Link } from "../router";
import { storage } from "../storage";
import { Spinner, Status } from "../ui";
import type { Data } from "./Dashboard";
import { PaymentDetail } from "./PaymentDetail";
import { Snippet, snippetKey } from "./Products";

export function Home(data: Data) {
  const { merchant, invoices, products, health } = data;
  const [open, setOpen] = useState("");
  if (!invoices || !products) return <Spinner label="Loading…" />;

  const paid = invoices.filter((invoice) => invoice.paidAmount !== "0");
  const dollars = paid.filter((invoice) => invoice.currency === "USD");
  const received = dollars.reduce((sum, invoice) => sum + BigInt(invoice.paidAmount) - BigInt(invoice.refundedAmount), 0n);
  const orders = dollars.filter((invoice) => invoice.status === "paid" || invoice.status === "overpaid").length;
  const copied = Boolean(storage.get(snippetKey(merchant.id))) || paid.length > 0;
  const setup = [
    { done: products.length > 0 || paid.length > 0, name: "Add a product", link: "Add product", to: "/dashboard/products" },
    { done: copied, name: "Paste the snippet into your website", link: "Get the snippet", to: "/dashboard/products" },
    { done: paid.length > 0, name: "Take your first payment", link: "Preview your checkout", to: "/dashboard/products" },
  ];
  const next = setup.findIndex((item) => !item.done);

  return <div className="stack page">
    <h1>Home</h1>
    <section className="card total">
      <p>Received from customers</p>
      <strong>{usd(received)}</strong>
      <span>{orders} paid {orders === 1 ? "order" : "orders"}, after refunds</span>
    </section>
    {next >= 0 && <section className="card">
      <h2>Finish setting up</h2>
      <ol className="checklist">
        {setup.map((item, index) => <li key={item.name} className={item.done ? "done" : ""}>
          <span className="tick" aria-hidden="true">{item.done ? "✓" : index + 1}</span>
          <span>{item.name}<span className="sr-only">{item.done ? " (done)" : " (to do)"}</span></span>
          {index === next && <Link className="btn dark" to={item.to}>{item.link}</Link>}
        </li>)}
      </ol>
      {next === 1 && products[0] && <Snippet productId={products[0].id} merchantId={merchant.id} />}
    </section>}
    <section className="card">
      <div className="row between"><h2>Recent payments</h2>{paid.length > 0 && <Link to="/dashboard/payments">See all</Link>}</div>
      {paid.length ? <ul className="recent">
        {paid.slice(0, 5).map((invoice) => <li key={invoice.id}>
          <button type="button" onClick={() => setOpen(invoice.id)}>
            <span><b>{invoice.description || "Order"}</b><small>{shortDate(invoice.createdAt)}</small></span>
            <span className="amount">{invoiceAmount(invoice, invoice.paidAmount, health?.settlement)}</span>
            <Status status={invoice.status} />
          </button>
        </li>)}
      </ul> : <p className="muted">Payments show up here a few seconds after a customer pays.</p>}
    </section>
    {open && <PaymentDetail id={open} merchant={merchant} health={health} onClose={() => setOpen("")} />}
  </div>;
}
