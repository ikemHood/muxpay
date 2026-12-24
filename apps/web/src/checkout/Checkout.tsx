import { useEffect, useRef, useState } from "react";
import { USDC } from "@muxpay/sdk/network";
import type { Health, InvoiceDetail } from "@muxpay/sdk/types";
import { api, errorMessage } from "../api";
import { CrossChainPayment } from "../CrossChainPayment";
import { invoiceAmount, txExplorer } from "../format";
import { Spinner, usePoll } from "../ui";
import { framed, useHealth, useNow, useWalletReach } from "./hooks";
import { MethodPicker } from "./MethodPicker";
import { arcAmount, arcTransfer, countdown, payableQuotes, quoted } from "./options";
import { PayByAddress } from "./PayByAddress";
import { Shell } from "./Shell";
import { OrderNotices, Paid } from "./states";

export function Checkout({ id, initialMethod = "", onPaid, onDone, onRestart }: {
  id: string; initialMethod?: string;
  onPaid?: () => void; onDone?: () => void; onRestart?: () => void;
}) {
  const order = usePoll(() => api<InvoiceDetail>(`invoices/${id}`), 3000, id);
  const invoice = order.data;
  // Wait for health: it names the treasury token, which payers must not be offered.
  const health = useHealth();
  const now = useNow();
  const reach = useWalletReach();
  const [method, setMethod] = useState(initialMethod);
  const [walletBusy, setWalletBusy] = useState(false);
  const [walletMessage, setWalletMessage] = useState("");
  const [paymentHash, setPaymentHash] = useState("");
  const [handoff, setHandoff] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const popup = useRef<Window | null>(null);

  const settled = invoice?.status === "paid" || invoice?.status === "overpaid";
  useEffect(() => { if (settled) onPaid?.(); }, [settled]);

  if (!invoice || !health) {
    return <Shell>{order.error ? <p className="notice" role="alert">{order.error}</p> : <Spinner label="Loading your order…" />}</Shell>;
  }

  const quotes = payableQuotes(invoice, health);
  const usdcQuote = health.crossChainEnabled && invoice.currency === "USD" ? quotes.find(({ token }) => token === USDC) : undefined;
  const { ownBurn, sent: crossChainSent } = arcTransfer(invoice);
  const fromArc = crossChainSent || (method === "arc" && Boolean(usdcQuote));
  const selectedQuote = quotes.find((quote) => quote.token === method) ?? quotes[0];
  const canPay = (invoice.status === "pending" || invoice.status === "partial") && now < invoice.expiresAt;
  const due = (BigInt(invoice.amount) - BigInt(invoice.paidAmount)).toString();
  const title = invoice.description || "Your order";
  const price = invoiceAmount(invoice, invoice.amount, health.settlement);
  const arcPrice = usdcQuote && arcAmount(usdcQuote);
  const owed = fromArc ? `${arcPrice ?? ""} USDC`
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

  if (settled) return <Paid invoice={invoice} title={title} price={price} onDone={onDone} />;

  const late = invoice.payments.some((payment) => payment.late);
  const unconfirmed = !crossChainSent && invoice.crossChain.some(({ status }) => status === "attesting");

  return <Shell merchant={invoice.merchantName} title={title} price={price}>
    <OrderNotices invoice={invoice} health={health} due={due} canPay={canPay}
      paying={crossChainSent || Boolean(paymentHash)} onRestart={onRestart} />

    {canPay && !paymentHash && !handoff && !crossChainSent && quotes.length > 0 && <MethodPicker
      quotes={quotes} arc={arcPrice} selected={fromArc ? "arc" : selectedQuote?.token} disabled={walletBusy}
      onSelect={(next) => { setMethod(next); setWalletMessage(""); }} />}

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

    {paymentHash && !late && <div className="progress-box" role="status">
      <strong>Payment sent. Confirming…</strong>
      <ol className="progress"><li className="done">Sent</li><li className="active">Confirmed</li></ol>
      <a href={txExplorer + paymentHash} target="_blank" rel="noreferrer">View the payment</a>
    </div>}
    {walletMessage && <p className="notice" role="alert">{walletMessage}</p>}
    {order.error && <p className="notice" role="status">{order.error}</p>}

    {canPay && !paymentHash && !fromArc && !handoff && <PayByAddress address={invoice.address} token={token} owed={owed} />}

    {canPay && <p className="hint center">{quotes.length ? "Rate held for " : "Expires in "}{countdown(invoice.expiresAt - now)}</p>}
  </Shell>;
}
