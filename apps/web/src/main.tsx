import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { createRoot } from "react-dom/client";
import QRCode from "qrcode";
import { toUnits } from "@muxpay/sdk/amount";
import { USDC, XLM } from "@muxpay/sdk/network";
import type { GuardStatus, Health, Invoice, InvoiceDetail, InvoiceStatus, Refund, SweepResult, TreasuryBalances } from "@muxpay/sdk/types";
import "./styles.css";

const txExplorer = "https://stellar.expert/explorer/testnet/tx/";
const statusLabels: Record<InvoiceStatus, string> = {
  pending: "Pending", partial: "Partially paid", paid: "Paid", overpaid: "Overpaid",
  refunded: "Refunded", expired: "Expired",
};

async function api<T>(path: string, options?: { body: object; key: string }): Promise<T> {
  const response = await fetch(`/api/${path}`, {
    method: options ? "POST" : "GET",
    headers: options ? { "Content-Type": "application/json", Authorization: `Bearer ${options.key}` } : undefined,
    body: options ? JSON.stringify(options.body) : undefined,
  });
  if (!response.ok) {
    const data: { error?: string } = await response.json().catch(() => ({}));
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return response.json() as Promise<T>;
}

function tokenName(token: string, settlement?: string) {
  if (token === XLM) return "XLM";
  if (token === USDC) return "Circle USDC";
  if (token === settlement) return "mUSDC";
  return `${token.slice(0, 6)}…${token.slice(-4)}`;
}

function decimalAmount(amount: string, decimals: number) {
  const units = BigInt(amount);
  const scale = 10n ** BigInt(decimals);
  const fraction = decimals ? String(units % scale).padStart(decimals, "0").replace(/0+$/, "") : "";
  return `${(units / scale).toLocaleString("en-US")}${fraction ? `.${fraction}` : ""}`;
}

function usdAmount(amount: string) {
  const [whole, fraction = ""] = decimalAmount(amount, 7).split(".");
  return `$${whole}.${fraction.padEnd(2, "0")}`;
}

// XLM, Circle USDC and mUSDC all use seven decimal places.
function hasKnownDecimals(token: string, settlement?: string) {
  return token === XLM || token === USDC || token === settlement;
}

function displayAmount(amount: string, token: string, settlement?: string) {
  if (!hasKnownDecimals(token, settlement)) return `${amount} base units`;
  return `${decimalAmount(amount, 7)} ${tokenName(token, settlement)}`;
}

function invoiceAmount(invoice: Invoice, amount = invoice.amount, settlement?: string) {
  return invoice.currency === "USD" ? usdAmount(amount) : displayAmount(amount, invoice.token, settlement);
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}

function Status({ status }: { status: InvoiceStatus }) {
  return <span className={`status ${status}`}>{statusLabels[status]}</span>;
}

function Copy({ value, label }: { value: string; label: string }) {
  const [feedback, setFeedback] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback("Copied");
    } catch {
      setFeedback("Select and copy manually");
    }
  }
  return <button className="secondary" type="button" onClick={copy}>{feedback || label}</button>;
}

function Checkout({ id }: { id: string }) {
  const [invoice, setInvoice] = useState<InvoiceDetail>();
  const [loadError, setLoadError] = useState("");
  const [qr, setQr] = useState("");
  const [walletBusy, setWalletBusy] = useState(false);
  const [walletMessage, setWalletMessage] = useState("");
  const [paymentHash, setPaymentHash] = useState("");
  const [paymentToken, setPaymentToken] = useState("");
  const [health, setHealth] = useState<Health>();
  const quotes = invoice?.dueQuotes ?? [];
  const selectedQuote = quotes.find((quote) => quote.token === paymentToken) ?? quotes[0];

  useEffect(() => {
    api<Health>("health").then(setHealth, () => undefined);
  }, []);

  useEffect(() => {
    document.title = "Pay invoice | MuxPay";
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const data = await api<InvoiceDetail>(`invoices/${id}`);
        if (active) {
          setInvoice(data);
          setLoadError("");
        }
      } catch (error) {
        if (active) setLoadError(errorMessage(error));
      } finally {
        if (active) timer = setTimeout(refresh, 3000);
      }
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [id]);

  const address = invoice?.address;
  useEffect(() => {
    if (!address) return;
    let active = true;
    QRCode.toDataURL(address, { width: 208, margin: 2 }).then(
      (value) => { if (active) setQr(value); },
      () => { if (active) setQr(""); },
    );
    return () => { active = false; };
  }, [address]);

  async function pay() {
    if (!invoice) return;
    if (Date.now() >= invoice.expiresAt) {
      setWalletMessage("This invoice has expired. Request a new invoice before paying.");
      return;
    }
    setWalletBusy(true);
    setWalletMessage("");
    try {
      const [health, wallet] = await Promise.all([api<Health>("health"), import("./wallet")]);
      const token = selectedQuote?.token ?? invoice.token;
      const amount = selectedQuote?.amount ?? (BigInt(invoice.amount) - BigInt(invoice.paidAmount)).toString();
      setPaymentHash(await wallet.payWithWallet({ address: invoice.address, token, amount }, health.rpcUrl));
    } catch (error) {
      setWalletMessage(errorMessage(error));
    } finally {
      setWalletBusy(false);
    }
  }

  if (!invoice) return <section className="panel checkout"><h1>Pay invoice</h1><p role="status">{loadError || "Loading invoice…"}</p></section>;
  const canPay = (invoice.status === "pending" || invoice.status === "partial") && Date.now() < invoice.expiresAt;
  const due = (BigInt(invoice.amount) - BigInt(invoice.paidAmount)).toString();
  return (
    <section className="panel checkout">
      <div className="section-heading"><h1>Invoice {invoice.id}</h1><Status status={invoice.status} /></div>
      {invoice.description && <p className="muted">{invoice.description}</p>}
      <div className="due">
        <span className="muted">{canPay ? "Amount due" : "Invoice amount"}</span>
        <strong>{invoiceAmount(invoice, canPay ? due : invoice.amount, health?.settlement)}</strong>
        {!invoice.currency && invoice.token !== XLM && invoice.token !== USDC && <code>{invoice.token}</code>}
      </div>
      {invoice.paidAmount !== "0" && <p className="muted">Received {invoiceAmount(invoice, invoice.paidAmount, health?.settlement)}</p>}
      {canPay && (
        <>
          {quotes.length > 0 && <fieldset className="payment-options">
            <legend>Pay with</legend>
            {quotes.map((quote) => <label key={quote.token}>
              <input type="radio" name="payment-token" checked={selectedQuote?.token === quote.token}
                disabled={walletBusy} onChange={() => setPaymentToken(quote.token)} />
              {decimalAmount(quote.amount, quote.decimals)} {quote.label}
              {quote.label === "mUSDC" && " (testnet stand-in)"}
            </label>)}
            {selectedQuote && <code>{selectedQuote.token}</code>}
            <small>Rate locked until {new Date(invoice.expiresAt).toLocaleString()}.</small>
          </fieldset>}
          {qr && <img className="qr" src={qr} width="208" height="208" alt="QR code for the invoice deposit address" />}
          <div className="address-block">
            <span>Deposit address</span>
            <code>{invoice.address}</code>
            <Copy value={invoice.address} label="Copy address" />
          </div>
          <button className="primary pay" type="button" disabled={walletBusy || Boolean(paymentHash) || Boolean(loadError)} onClick={pay}>
            {walletBusy ? "Waiting for wallet…" : "Pay with wallet"}
          </button>
        </>
      )}
      {paymentHash && <p role="status"><a href={txExplorer + paymentHash} target="_blank" rel="noreferrer">View submitted payment</a></p>}
      {walletMessage && <p className="notice" role="status">{walletMessage}</p>}
      {loadError && <p className="notice" role="status">{loadError}</p>}
    </section>
  );
}

function Dashboard() {
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [health, setHealth] = useState<Health>();
  const [selected, setSelected] = useState("");
  const [detail, setDetail] = useState<InvoiceDetail>();
  const [apiKey, setApiKey] = useState("");
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("");
  const [token, setToken] = useState("");
  const [currency, setCurrency] = useState("token");
  const [expires, setExpires] = useState("");
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    document.title = "Invoices | MuxPay";
    api<Health>("health").then(setHealth, (error) => setLoadError(errorMessage(error)));
  }, []);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const [list, invoice] = await Promise.all([
          api<Invoice[]>("invoices"),
          selected ? api<InvoiceDetail>(`invoices/${selected}`) : Promise.resolve(undefined),
        ]);
        if (active) {
          setInvoices(list);
          setDetail(invoice);
          setLoadError("");
          setReady(true);
        }
      } catch (error) {
        if (active) setLoadError(errorMessage(error));
      } finally {
        if (active) timer = setTimeout(refresh, 3000);
      }
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [selected]);

  const settlement = health?.settlement;
  const defaultToken = health?.acceptedTokens.includes(XLM) ? XLM : health?.acceptedTokens[0] ?? XLM;
  const invoiceToken = token || defaultToken;
  const decimalInput = currency === "USD" || hasKnownDecimals(invoiceToken, settlement);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const created = await api<Invoice>("invoices", {
        key: apiKey,
        body: {
          ...(currency === "USD" ? { currency, amountUsd: toUnits(amount) } : { amount: decimalInput ? toUnits(amount) : amount, token: token || undefined }),
          description, expiresInSec: expires ? Number(expires) : undefined,
        },
      });
      setAmount("");
      setDescription("");
      setExpires("");
      setDetail(undefined);
      setSelected(created.id);
      setInvoices((current) => [created, ...current.filter((invoice) => invoice.id !== created.id)]);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function refund() {
    if (!detail) return;
    setBusy(true);
    setError("");
    try {
      const fullAmount = BigInt(detail.paidAmount) - BigInt(detail.refundedAmount);
      const body = fullAmount > BigInt(detail.refundableAmount) ? { amount: detail.refundableAmount } : {};
      const result = await api<Refund>(`invoices/${detail.id}/refund`, { key: apiKey, body });
      setDetail((current) => current?.id === detail.id
        ? { ...current, refunds: [result, ...current.refunds.filter((refund) => refund.txHash !== result.txHash)] }
        : current);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  const pendingRefund = detail?.refunds.some((refund) => refund.status === "pending");
  const canRefund = health?.refundsEnabled && detail && BigInt(detail.refundableAmount) > 0n;
  return (
    <div className="dashboard">
      <h1>Invoices</h1>
      <div className="dashboard-grid">
        <section className="panel">
          <h2>Create invoice</h2>
          <form onSubmit={create}>
            <label>Merchant API key<input type="password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} required /></label>
            <label>Description<input value={description} onChange={(event) => setDescription(event.target.value)} maxLength={1000} /></label>
            <div className="form-row">
              <label>Currency
                <select value={currency} onChange={(event) => { setCurrency(event.target.value); setAmount(""); }}>
                  <option value="token">Token</option>
                  {health?.treasuryEnabled && <option value="USD">USD</option>}
                </select>
              </label>
              <label>Amount in {currency === "USD" ? "USD" : decimalInput ? tokenName(invoiceToken, settlement) : "base units"}
                <input required inputMode={decimalInput ? "decimal" : "numeric"}
                  placeholder={decimalInput ? "12.50" : undefined}
                  title={decimalInput ? "Use digits and up to 7 decimal places, for example 12.50" : "Use a whole number"}
                  pattern={decimalInput ? "[0-9]+([.][0-9]{1,7})?" : "[1-9][0-9]{0,38}"}
                  value={amount} onChange={(event) => setAmount(event.target.value)} />
              </label>
            </div>
            {currency === "token" && <label>Token
              <select value={token} onChange={(event) => { setToken(event.target.value); setAmount(""); }}>
                <option value="">Default ({tokenName(defaultToken, settlement)})</option>
                {health?.acceptedTokens.map((item) => <option key={item} value={item}>{tokenName(item, settlement)}</option>)}
              </select>
            </label>}
            <label>Expires in seconds<input type="number" min="1" max="31536000" placeholder="86400" value={expires} onChange={(event) => setExpires(event.target.value)} /></label>
            <button className="primary" disabled={busy || !health} type="submit">Create invoice</button>
          </form>
        </section>
        <section className="panel invoice-list">
          <h2>Recent invoices</h2>
          {invoices.length ? (
            <ul>
              {invoices.map((invoice) => (
                <li key={invoice.id}>
                  <button className="invoice-row" aria-pressed={selected === invoice.id} onClick={() => {
                    if (selected !== invoice.id) setDetail(undefined);
                    setSelected(invoice.id);
                  }}>
                    <span><strong>{invoice.description || `Invoice ${invoice.id}`}</strong><small>{invoiceAmount(invoice, invoice.amount, settlement)}</small></span>
                    <Status status={invoice.status} />
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className="muted">{ready ? "No invoices yet." : "Loading invoices…"}</p>}
        </section>
        {detail && (
          <section className="panel detail">
            <div className="section-heading"><h2>{detail.description || `Invoice ${detail.id}`}</h2><Status status={detail.status} /></div>
            <dl>
              <div><dt>Invoice amount</dt><dd>{invoiceAmount(detail, detail.amount, settlement)}</dd></div>
              <div><dt>Received</dt><dd>{invoiceAmount(detail, detail.paidAmount, settlement)}</dd></div>
              <div><dt>Refunded</dt><dd>{invoiceAmount(detail, detail.refundedAmount, settlement)}</dd></div>
            </dl>
            <code>{detail.address}</code>
            <div className="actions">
              <a className="primary" href={`/pay/${detail.id}`}>Open checkout</a>
              <Copy key={detail.id} value={detail.payUri} label="Copy checkout link" />
              {canRefund && <button className="secondary" type="button" disabled={busy || pendingRefund || !apiKey} onClick={refund}>
                {pendingRefund ? "Refund pending…" : `Refund ${displayAmount(detail.refundableAmount, detail.token, settlement)}`}
              </button>}
            </div>
            <h3>Payments</h3>
            {detail.payments.length ? (
              <ul className="transactions">{detail.payments.map((payment) => (
                <li key={`${payment.txHash}:${payment.eventId}`}>
                  <span>{displayAmount(payment.amount, payment.token, settlement)}{!detail.currency && payment.token !== detail.token && " · Different token"}</span>
                  <code>{payment.from}</code>
                  <a href={txExplorer + payment.txHash} target="_blank" rel="noreferrer">View payment</a>
                </li>
              ))}</ul>
            ) : <p className="muted">No payments yet.</p>}
            {detail.refunds.length > 0 && <><h3>Refunds</h3><ul className="transactions">{detail.refunds.map((refund) => (
              <li key={refund.txHash}>
                <span>{displayAmount(refund.amount, detail.token, settlement)} · {refund.status}</span>
                <code>{refund.to}</code>
                {refund.status === "succeeded" && <a href={txExplorer + refund.txHash} target="_blank" rel="noreferrer">View refund</a>}
              </li>
            ))}</ul></>}
          </section>
        )}
      </div>
      {health?.treasuryEnabled && <Treasury apiKey={apiKey} />}
      {(error || loadError) && <p className="notice" role="alert">{error || loadError}</p>}
    </div>
  );
}

function Treasury({ apiKey }: { apiKey: string }) {
  const [data, setData] = useState<TreasuryBalances>();
  const [asset, setAsset] = useState("XLM");
  const [guard, setGuard] = useState<GuardStatus>();
  const [result, setResult] = useState<SweepResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [oracleError, setOracleError] = useState("");
  const refresh = () => api<TreasuryBalances>("balances").then(setData, (error) => setError(errorMessage(error)));

  useEffect(() => { void refresh(); }, []);
  useEffect(() => {
    let active = true;
    setGuard(undefined);
    setOracleError("");
    api<GuardStatus>(`guard/${asset}`).then(
      (report) => { if (active) setGuard(report); },
      (error) => { if (active) setOracleError(errorMessage(error)); },
    );
    return () => { active = false; };
  }, [asset]);

  async function convert(token: string, route: "demo" | "soroswap-usdc") {
    setBusy(true);
    setError("");
    setResult(undefined);
    try {
      const outcome = await api<SweepResult>("sweep", {
        key: apiKey, body: { token, route, amount: route === "soroswap-usdc" ? "100000000" : undefined },
      });
      setResult(outcome);
      if (outcome.txHash) await refresh();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  const settlement = data?.balances.find((balance) => balance.token === data.settlement);
  const assets = [...new Set(["XLM", "USDC", ...(data?.balances.flatMap(({ asset }) => asset ? [asset] : []) ?? [])])];
  return <section className="panel treasury">
    <div className="section-heading">
      <h2>Treasury</h2>
      <button className="secondary" type="button" onClick={() => { setError(""); void refresh(); }}>Refresh balances</button>
    </div>
    <p className="muted">mUSDC is a testnet stand-in. The Circle USDC pool quotes well outside the oracle price.</p>
    {data ? <div className="table-scroll"><table>
      <thead><tr><th scope="col">Token</th><th scope="col">Balance</th><th scope="col">USD value</th><th scope="col">Actions</th></tr></thead>
      <tbody>{data.balances.map((balance) => <tr key={balance.token}>
        <th scope="row">{balance.label}</th>
        <td>{decimalAmount(balance.amount, balance.decimals)}</td>
        <td>{balance.valueUsd === null ? "Unavailable" : usdAmount(balance.valueUsd)}</td>
        <td><div className="actions">
          {balance.token !== data.settlement && <button className="primary" type="button"
            disabled={busy || !apiKey || balance.amount === "0" || !balance.asset}
            onClick={() => void convert(balance.token, "demo")}>Convert to {settlement?.label}</button>}
          {balance.token === XLM && <button className="secondary" type="button" disabled={busy || !apiKey}
            onClick={() => void convert(XLM, "soroswap-usdc")}>Check 10 XLM against Circle USDC</button>}
        </div></td>
      </tr>)}</tbody>
    </table></div> : <p role="status">Loading treasury balances…</p>}
    {busy && <p role="status">Checking the pool…</p>}
    {result && <div role="status" className={`sweep-decision ${result.decision?.ok ? "approved" : "blocked"}`}>
      <h3>{result.decision?.ok ? "Approved" : result.reason === "RouterRejected" ? "Pool quote unavailable" : "Blocked by price guard"}</h3>
      {result.decision && <dl>
        {([
          ["Fair output", result.decision.fairOut], ["Minimum output", result.decision.minOut], ["Pool quote", result.decision.poolOut],
        ] as const).map(([label, amount]) => <div key={label}><dt>{label}</dt>
          <dd>{decimalAmount(amount, result.settlement.decimals)} {result.settlement.label}</dd></div>)}
        <div><dt>Deviation</dt><dd>{decimalAmount(String(result.decision.poolDeviationBps), 2)}%</dd></div>
      </dl>}
      {result.reason && <p>{{
        PoolPriceDeviates: "The pool quote is outside the allowed price range.",
        PriceGuardRejected: "The guard could not produce a usable reference price.",
        RouterRejected: "Soroswap could not quote this route.",
        RoutePreviewOnly: "Circle USDC is available for comparison only.",
        SweepFailed: "The sweep failed. Refresh balances and check the vault before retrying.",
      }[result.reason] ?? result.reason}</p>}
      {result.txHash && <a href={txExplorer + result.txHash} target="_blank" rel="noreferrer">View conversion</a>}
    </div>}
    {error && <p className="notice" role="alert">{error}</p>}
    <div className="section-heading oracle-heading">
      <h3>Oracle readings</h3>
      <label>Asset<select value={asset} onChange={(event) => setAsset(event.target.value)}>
        {assets.map((item) => <option key={item}>{item}</option>)}
      </select></label>
    </div>
    {guard ? <>
      <p className="muted">{guard.price ? `Guard price $${decimalAmount(guard.price.price, 14)}` : guard.error}</p>
      <div className="table-scroll"><table>
        <thead><tr><th scope="col">Source</th><th scope="col">Price (USD)</th><th scope="col">Age at ledger close</th><th scope="col">Used</th></tr></thead>
        <tbody>{guard.readings.map((reading) => <tr key={reading.source}>
          <th scope="row">{reading.source}</th>
          <td>{reading.price === null ? "Unavailable" : `$${decimalAmount(reading.price, 14)}`}</td>
          <td>{reading.ageSecs === null ? "Unavailable" : `${reading.ageSecs} s`}</td>
          <td>{reading.used ? "Yes" : "No"}</td>
        </tr>)}</tbody>
      </table></div>
    </> : <p role="status">{oracleError || "Loading oracle readings…"}</p>}
  </section>;
}

function App() {
  const id = /^\/pay\/(\d+)\/?$/.exec(window.location.pathname)?.[1];
  return (
    <>
      <header><div className="nav"><a className="brand" href="/">Mux<span>Pay</span></a><span className="network">Stellar testnet</span></div></header>
      <main>{id ? <Checkout id={id} /> : window.location.pathname === "/" ? <Dashboard /> : <h1>Page not found</h1>}</main>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
