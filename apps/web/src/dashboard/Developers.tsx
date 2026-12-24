import { useEffect, useState } from "react";
import type { FormEvent } from "react";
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
    <Webhook />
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

interface WebhookSetting { url: string | null; secret?: string; fromEnv?: boolean }

function Webhook() {
  const [saved, setSaved] = useState<WebhookSetting>();
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [confirming, setConfirming] = useState<"secret" | "remove">();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function show(next: WebhookSetting) {
    setSaved(next);
    setUrl(next.url ?? "");
    setSecret((last) => next.secret ?? (next.url ? last : ""));
  }

  async function run(work: () => Promise<WebhookSetting>) {
    setConfirming(undefined);
    setBusy(true);
    setError("");
    try {
      show(await work());
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { void run(() => api<WebhookSetting>("me/webhook")); }, []);

  function save(event: FormEvent) {
    event.preventDefault();
    void run(() => api<WebhookSetting>("me/webhook", { url: url.trim() }));
  }

  async function remove() {
    const response = await fetch("/api/me/webhook", { method: "DELETE" });
    if (!response.ok) throw new Error("Could not remove the webhook. Try again.");
    return { url: null };
  }

  return <section className="card">
    <h2>Webhook</h2>
    <p className="muted">MuxPay posts an event to this address when an invoice is paid or refunded.</p>
    {secret && <div className="snippet" role="status">
      <p className="notice">Copy this signing secret now. It is shown only once.</p>
      <pre tabIndex={0}><code>{secret}</code></pre>
      <Copy className="btn dark" value={secret} label="Copy secret" />
    </div>}
    {saved && <form className="stack" onSubmit={save}>
      <label className="field">Address
        <input type="url" value={url} onChange={(event) => setUrl(event.target.value)} required
          placeholder="https://shop.example/muxpay" />
      </label>
      <div className="row">
        <button className="btn ghost" type="submit" disabled={busy || !url.trim()}>Save</button>
        {saved.url && <>
          <button className="btn ghost" type="button" disabled={busy} onClick={() => setConfirming("secret")}>New secret</button>
          <button className="btn ghost" type="button" disabled={busy} onClick={() => setConfirming("remove")}>Remove</button>
        </>}
      </div>
    </form>}
    {error && <p className="notice" role="alert">{error}</p>}
    {confirming === "secret" && <Dialog title="Replace the signing secret?" onClose={() => setConfirming(undefined)}>
      <p>Events are signed with the new secret straight away, so your server rejects them until you update it.</p>
      <div className="row">
        <button className="btn danger" type="button"
          onClick={() => void run(() => api<WebhookSetting>("me/webhook/secret", {}))}>Replace secret</button>
        <button className="btn ghost" type="button" onClick={() => setConfirming(undefined)}>Keep it</button>
      </div>
    </Dialog>}
    {confirming === "remove" && <Dialog title="Remove your webhook?" onClose={() => setConfirming(undefined)}>
      <p>Events that have not been delivered yet are dropped, and the secret stops being used.</p>
      <div className="row">
        <button className="btn danger" type="button" onClick={() => void run(remove)}>Remove</button>
        <button className="btn ghost" type="button" onClick={() => setConfirming(undefined)}>Keep it</button>
      </div>
    </Dialog>}
  </section>;
}

function Code({ text }: { text: string }) {
  return <div className="snippet"><pre tabIndex={0}><code>{text}</code></pre><Copy value={text} label="Copy" /></div>;
}
