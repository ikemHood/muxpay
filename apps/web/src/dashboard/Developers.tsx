import { useState } from "react";
import { api, errorMessage } from "../api";
import { Copy, Dialog } from "../ui";
import type { Data } from "./Dashboard";

export function Developers({ merchant }: Data) {
  const [apiKey, setApiKey] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const origin = window.location.origin;
  const exists = merchant.hasApiKey || Boolean(apiKey);
  const create = `curl ${origin}/api/invoices \\
  -H "Authorization: Bearer $MUXPAY_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"currency": "USD",
       "amountUsd": "140000000",
       "description": "House blend, 250 g"}'`;
  const check = `curl ${origin}/api/invoices/$INVOICE_ID`;
  const listen = `window.addEventListener("muxpay:paid", (event) => {
  // Update the page only. Your server still checks the order.
  fetch("/confirm-order", { method: "POST", body: event.detail.invoiceId });
});`;

  async function generate() {
    setConfirming(false);
    setBusy(true);
    setError("");
    try {
      setApiKey((await api<{ apiKey: string }>("me/api-key", {})).apiKey);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return <div className="stack page">
    <h1>Developers</h1>
    <section className="card">
      <h2>API key</h2>
      <p className="muted">For creating invoices from your server. Keep it out of your website's code.</p>
      {apiKey && <div className="snippet" role="status">
        <p className="notice">Copy this key now. It is shown only once.</p>
        <pre tabIndex={0}><code>{apiKey}</code></pre>
        <Copy className="btn dark" value={apiKey} label="Copy key" />
      </div>}
      <button className="btn ghost" type="button" disabled={busy}
        onClick={() => exists ? setConfirming(true) : void generate()}>{exists ? "Replace API key" : "Create API key"}</button>
      {error && <p className="notice" role="alert">{error}</p>}
    </section>
    <section className="card">
      <h2>Create an invoice</h2>
      <p className="muted">Amounts have 7 decimal places, so <code>140000000</code> is $14.00. The response includes a payment link, <code>payUri</code>.</p>
      <Code text={create} />
    </section>
    <section className="card">
      <h2>Confirm an order before you ship it</h2>
      <p className="muted">The <code>muxpay:paid</code> browser event is only for your page's interface, and anyone can fake it. Send its invoice ID to your server.</p>
      <Code text={listen} />
      <p>On your server, look the invoice up:</p>
      <Code text={check} />
      <p>Fulfil the order only if <code>status</code> is <code>"paid"</code> or <code>"overpaid"</code>, <code>productId</code> is the product you sold and <code>amountUsd</code> is its price. Remember the invoice ID, so one payment ships one order.</p>
    </section>
    {confirming && <Dialog title="Replace your API key?" onClose={() => setConfirming(false)}>
      <p>The current key stops working straight away.</p>
      <div className="row">
        <button className="btn danger" type="button" onClick={() => void generate()}>Replace key</button>
        <button className="btn ghost" type="button" onClick={() => setConfirming(false)}>Keep it</button>
      </div>
    </Dialog>}
  </div>;
}

function Code({ text }: { text: string }) {
  return <div className="snippet"><pre tabIndex={0}><code>{text}</code></pre><Copy value={text} label="Copy" /></div>;
}
