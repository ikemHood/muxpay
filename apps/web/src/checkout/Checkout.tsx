import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import QRCode from "qrcode";
import { USDC, XLM } from "@muxpay/sdk/network";
import type { Health, InvoiceDetail, LockedQuote } from "@muxpay/sdk/types";
import { api, errorMessage } from "../api";
import { CrossChainPayment } from "../CrossChainPayment";
import { decimalAmount, invoiceAmount, tokenAmount, txExplorer } from "../format";
import { storage } from "../storage";
import { Copy, Spinner, usePoll } from "../ui";

const framed = window.self !== window.top;

/** The payment window's frame: who is being paid, for what, and how much. */
export function Shell({ merchant, title, price, children }: {
  merchant?: string; title?: string; price?: string; children: ReactNode;
}) {
  return <div className="pay-card">
    <div className="pay-head">
      <span className="pay-merchant">{merchant ?? "\u00a0"}</span>
      <div><h1>{title ?? "Checkout"}</h1>{price && <strong>{price}</strong>}</div>
    </div>
    <div className="pay-body">{children}</div>
    <p className="pay-foot">Powered by <b>MuxPay</b> · Testnet</p>
  </div>;
}

export function Checkout({ id, initialMethod = "", onPaid, onDone, onRestart }: {
  id: string; initialMethod?: string;
  onPaid?: () => void; onDone?: () => void; onRestart?: () => void;
}) {
  const order = usePoll(() => api<InvoiceDetail>(`invoices/${id}`), 3000, id);
  const invoice = order.data;
  const [health, setHealth] = useState<Health>();
  const [method, setMethod] = useState(initialMethod);
  const [qr, setQr] = useState("");
  const [walletBusy, setWalletBusy] = useState(false);
  const [walletMessage, setWalletMessage] = useState("");
  const [paymentHash, setPaymentHash] = useState("");
  const [now, setNow] = useState(Date.now);
  // Inside another site's iframe, wallets may be out of reach. Assume so until one answers.
  const [reach, setReach] = useState({ stellar: !framed, arc: !framed });
  const [handoff, setHandoff] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const popup = useRef<Window | null>(null);

  // Wait for health: it names the treasury token, which payers must not be offered.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let active = true;
    const load = () => api<Health>("health").then(
      (value) => { if (active) setHealth(value); },
      () => { if (active) timer = setTimeout(load, 3000); },
    );
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!framed) return;
    void import("../wallet").then((wallet) => wallet.isWalletReachable())
      .then((stellar) => setReach((last) => ({ ...last, stellar })));
    // A transfer from Arc is only started where its hash can be saved.
    if (storage.set("muxpay:storage", "1")) {
      void import("../evm").then(({ findWallets }) => findWallets())
        .then((wallets) => setReach((last) => ({ ...last, arc: wallets.length > 0 })));
    }
  }, []);

  const address = invoice?.address;
  useEffect(() => {
    if (!address) return;
    let active = true;
    QRCode.toDataURL(address, { width: 320, margin: 1 }).then(
      (value) => { if (active) setQr(value); },
      () => { if (active) setQr(""); },
    );
    return () => { active = false; };
  }, [address]);

  const settled = invoice?.status === "paid" || invoice?.status === "overpaid";
  useEffect(() => { if (settled) onPaid?.(); }, [settled]);

  if (!invoice || !health) {
    return <Shell>{order.error ? <p className="notice" role="alert">{order.error}</p> : <Spinner label="Loading your order…" />}</Shell>;
  }

  // mUSDC stands in for USDC inside the treasury. Payers use real testnet assets.
  const dueQuotes = invoice.dueQuotes ?? [];
  const payable = dueQuotes.filter(({ token }) => token !== health.settlement);
  const quotes = [...(payable.length ? payable : dueQuotes)].sort((a, b) => Number(b.token === USDC) - Number(a.token === USDC));
  const usdcQuote = health.crossChainEnabled && invoice.currency === "USD" ? quotes.find(({ token }) => token === USDC) : undefined;
  // Anyone can report a transfer, so only this browser's own payment or one Circle confirmed locks the choice.
  const ownBurn = storage.get(`muxpay:burn:${id}`);
  const crossChainSent = Boolean(invoice.crossChain.some(({ burnTxHash, status }) =>
    status === "delivering" || status === "delivered" || (burnTxHash === ownBurn && status === "attesting")) ||
    (ownBurn && !invoice.crossChain.some(({ burnTxHash }) => burnTxHash === ownBurn)));
  const fromArc = crossChainSent || (method === "arc" && Boolean(usdcQuote));
  const selectedQuote = quotes.find((quote) => quote.token === method) ?? quotes[0];
  const canPay = (invoice.status === "pending" || invoice.status === "partial") && now < invoice.expiresAt;
  const due = (BigInt(invoice.amount) - BigInt(invoice.paidAmount)).toString();
  const title = invoice.description || "Your order";
  const price = invoiceAmount(invoice, invoice.amount, health.settlement);
  const name = (token: string, label: string) => token === USDC ? "USDC" : label;
  // Dollars are written with at least two decimals.
  const units = (value: string, decimals: number, dollars: boolean) => {
    const text = decimalAmount(value, decimals);
    return !dollars ? text : text.includes(".") ? text.replace(/\.(\d)$/, ".$10") : `${text}.00`;
  };
  const quoted = (quote: LockedQuote) =>
    `${units(quote.amount, quote.decimals, quote.token === USDC)} ${name(quote.token, quote.label)}`;

  const arcAmount = usdcQuote && units(((BigInt(usdcQuote.amount) + 9n) / 10n).toString(), 6, true);
  const owed = fromArc ? `${arcAmount ?? ""} USDC`
    : selectedQuote ? quoted(selectedQuote)
    : invoiceAmount(invoice, due, health.settlement);
  const token = selectedQuote?.token ?? invoice.token;
  const useWindow = framed && !(fromArc ? reach.arc : reach.stellar);

  async function pay() {
    if (!invoice) return;
    if (Date.now() >= invoice.expiresAt) {
      setWalletMessage("This checkout has expired. Start again before paying.");
      return;
    }
    setWalletBusy(true);
    setWalletMessage("");
    try {
      const [latest, wallet] = await Promise.all([api<Health>("health"), import("../wallet")]);
      const amount = selectedQuote?.amount ?? due;
      setPaymentHash(await wallet.payWithWallet({ address: invoice.address, token, amount }, latest.rpcUrl));
    } catch (error) {
      setWalletMessage(errorMessage(error));
    } finally {
      setWalletBusy(false);
    }
  }

  function openWindow() {
    setHandoff(true);
    // Reusing an open window must not reload it halfway through a payment.
    if (popup.current && !popup.current.closed) return popup.current.focus();
    popup.current = window.open(`/pay/${id}?window=1&method=${fromArc ? "arc" : token}`,
      `muxpay-${id}`, "popup,width=460,height=760");
    setBlocked(!popup.current);
  }

  if (settled) {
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

  const late = invoice.payments.filter((payment) => payment.late);
  const lateTotal = late.map(({ amount, token }) => tokenAmount(amount, token, health.settlement)).join(" and ");
  const unconfirmed = !crossChainSent && invoice.crossChain.some(({ status }) => status === "attesting");

  return <Shell merchant={invoice.merchantName} title={title} price={price}>
    {invoice.status === "refunded" && <p className="notice" role="status">This order was refunded.</p>}
    {late.length > 0 && invoice.status !== "refunded" && <div className="stack" role="status">
      <p className="notice">{invoice.latePayment === "refunded"
        ? `Your payment of ${lateTotal} arrived after this checkout expired, and ${invoice.merchantName} sent it back.`
        : `We received ${lateTotal}, but after this checkout expired, so the order isn't paid. Don't pay again. Contact ${invoice.merchantName} to get your money back.`}</p>
      <a href={txExplorer + late.at(-1)!.txHash} target="_blank" rel="noreferrer">View the payment</a>
      {onRestart && <button className="btn ghost" type="button" onClick={onRestart}>Start a new checkout</button>}
    </div>}
    {!canPay && !late.length && !crossChainSent && !paymentHash && invoice.status !== "refunded" && <div className="stack" role="status">
      <p className="notice">{invoice.paidAmount !== "0"
        ? `This checkout expired with ${invoiceAmount(invoice, invoice.paidAmount, health.settlement)} received. Contact ${invoice.merchantName} about it.`
        : "This checkout expired. If you already sent a payment, don't pay again. It will show here once it arrives."}</p>
      {onRestart && invoice.paidAmount === "0" && <button className="btn primary big" type="button" onClick={onRestart}>Start again</button>}
    </div>}
    {canPay && invoice.paidAmount !== "0" && <p className="notice" role="status">
      Received {invoiceAmount(invoice, invoice.paidAmount, health.settlement)}. {invoiceAmount(invoice, due, health.settlement)} left to pay.</p>}

    {canPay && !paymentHash && !handoff && !crossChainSent && quotes.length > 0 && <fieldset className="methods" disabled={walletBusy}>
      <legend>How do you want to pay?</legend>
      {quotes.map((quote) => <label key={quote.token}>
        <input type="radio" name="payment-method" checked={!fromArc && selectedQuote?.token === quote.token}
          onChange={() => { setMethod(quote.token); setWalletMessage(""); }} />
        <span><b>{name(quote.token, quote.label)}</b><small>On Stellar</small></span>
        <span className="amount">{quoted(quote)}</span>
      </label>)}
      {usdcQuote && <label>
        <input type="radio" name="payment-method" checked={fromArc} onChange={() => { setMethod("arc"); setWalletMessage(""); }} />
        <span><b>USDC</b><small>From Arc</small></span>
        <span className="amount">{arcAmount} USDC</span>
      </label>}
    </fieldset>}

    {unconfirmed && canPay && <p className="notice" role="status">A transfer from Arc is being confirmed for this order. If you sent it, wait here and don't pay again.</p>}

    {handoff ? <div className="progress-box" role="status">
      <strong>{crossChainSent ? "Your transfer is on its way" : "Finish paying in the MuxPay window"}</strong>
      <p>This updates by itself once your payment arrives.</p>
      {blocked && <a href={`/pay/${id}`} target="_blank" rel="noreferrer">Your browser blocked the window. Open it here.</a>}
      {!crossChainSent && <>
        <button className="btn ghost" type="button" onClick={openWindow}>Show the window</button>
        <button className="text-button" type="button" onClick={() => { setHandoff(false); popup.current?.close(); }}>Pay another way</button>
      </>}
    </div> : <>
      {(fromArc || ownBurn) && invoice.currency === "USD" && !(useWindow && !crossChainSent) &&
        <CrossChainPayment invoice={invoice} vault={invoice.vault} amount={canPay ? usdcQuote?.amount : undefined}
          label={`Pay ${owed}`} onBusy={setWalletBusy} />}
      {canPay && !paymentHash && useWindow && !crossChainSent && <>
        <button className="btn primary big" type="button" onClick={openWindow}>Pay {owed}</button>
        <p className="hint center">Opens a MuxPay window to connect your wallet.</p>
      </>}
      {canPay && !paymentHash && !useWindow && !fromArc &&
        <button className="btn primary big" type="button" disabled={walletBusy || Boolean(order.error)} onClick={pay}>
          {walletBusy ? "Waiting for your wallet…" : `Pay ${owed}`}
        </button>}
    </>}

    {paymentHash && !late.length && <div className="progress-box" role="status">
      <strong>Payment sent. Confirming…</strong>
      <ol className="progress"><li className="done">Sent</li><li className="active">Confirmed</li></ol>
      <a href={txExplorer + paymentHash} target="_blank" rel="noreferrer">View the payment</a>
    </div>}
    {walletMessage && <p className="notice" role="alert">{walletMessage}</p>}
    {order.error && <p className="notice" role="status">{order.error}</p>}

    {canPay && !paymentHash && !fromArc && !handoff && <details className="by-address">
      <summary>Pay by address instead</summary>
      <div>
      <p className="hint">Send exactly {owed} on Stellar testnet. Your wallet must support W addresses.</p>
      {qr && <img src={qr} width="160" height="160" alt="QR code of the payment address" />}
      <code>{invoice.address}</code>
      <Copy value={invoice.address} label="Copy address" />
      {token !== XLM && <details><summary>Token contract</summary><code>{token}</code></details>}
      </div>
    </details>}

    {canPay && <p className="hint center">{quotes.length ? "Rate held for " : "Expires in "}{countdown(invoice.expiresAt - now)}</p>}
  </Shell>;
}

function countdown(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)} h ${Math.floor(seconds % 3600 / 60)} min`;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
