import { useEffect, useState } from "react";
import { ARC_DOMAIN } from "@muxpay/sdk/cctp";
import type { InvoiceDetail } from "@muxpay/sdk/types";
import type { EvmWallet } from "./evm";
import { arcExplorer as explorer } from "./format";
import { storage } from "./storage";

const MIN_TIME_LEFT_MS = 5 * 60_000;

async function register(id: string, burnTxHash: string) {
  const response = await fetch(`/api/invoices/${id}/crosschain`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourceDomain: ARC_DOMAIN, burnTxHash }),
  });
  if (!response.ok) throw new Error(`Registration failed (${response.status})`);
}

export function CrossChainPayment({ invoice, vault, amount, label, onBusy }: {
  invoice: InvoiceDetail; vault: string; amount?: string; label: string; onBusy: (busy: boolean) => void;
}) {
  const key = `muxpay:burn:${invoice.id}`;
  // The burn survives a reload, so a sent payment is always reported and never sent twice.
  const [burn, setBurn] = useState(() => storage.get(key) ?? "");
  const [wallets, setWallets] = useState<EvmWallet[]>();
  const [step, setStep] = useState("");
  const [message, setMessage] = useState("");
  const [attempt, setAttempt] = useState(0);
  const transfer = invoice.crossChain.find(({ burnTxHash }) => burnTxHash === burn) ??
    (burn ? undefined : invoice.crossChain.find(({ status }) => status === "delivering" || status === "delivered"));

  useEffect(() => { void import("./evm").then(({ findWallets }) => findWallets()).then(setWallets); }, []);
  useEffect(() => {
    if (!burn || (transfer && transfer.status !== "failed")) return;
    if (transfer && !attempt) return;
    register(invoice.id, burn).catch(() => setTimeout(() => setAttempt((count) => count + 1), 5000));
  }, [burn, attempt]);

  async function pay(wallet: EvmWallet) {
    if (!amount) return;
    if (invoice.expiresAt - Date.now() < MIN_TIME_LEFT_MS) {
      setMessage("This invoice expires in under five minutes, which is too close for a transfer from another chain. Pay on Stellar or ask for a new invoice.");
      return;
    }
    setMessage("");
    onBusy(true);
    try {
      const { payFromArc } = await import("./evm");
      await payFromArc(wallet, { vault, invoiceId: invoice.id, amount }, setStep, (hash) => {
        localStorage.setItem(key, hash);
        setBurn(hash);
      });
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Something went wrong. Try again.");
    } finally {
      setStep("");
      onBusy(false);
    }
  }

  const sent = burn || transfer?.burnTxHash;
  if (sent) {
    const paid = invoice.status === "paid" || invoice.status === "overpaid";
    const failed = transfer?.status === "failed";
    // 1 sent, 2 confirmed by Circle, 3 arrived on Stellar.
    const done = paid || transfer?.status === "delivered" ? 3 : transfer?.status === "delivering" ? 2 : 1;
    return <div className="progress-box" role="status">
      <strong>{paid ? "Paid from Arc" : failed ? "Transfer needs attention"
        : done === 3 ? "Arrived. Updating your order…"
        : done === 2 ? "Arriving on Stellar…" : "Sent. Circle is confirming the transfer…"}</strong>
      {!failed && <ol className="progress">
        {["Sent from Arc", "Confirmed by Circle", "Arrived"].map((name, index) =>
          <li key={name} className={index < done ? "done" : index === done ? "active" : ""}>{name}</li>)}
      </ol>}
      {failed && <>
        <p>{transfer.error}. Keep the transaction link below.</p>
        {burn && <button className="btn ghost" type="button" onClick={() => setAttempt((count) => count + 1)}>Check again</button>}
      </>}
      <a href={explorer + sent} target="_blank" rel="noreferrer">View the transfer on Arc</a>
    </div>;
  }
  if (!amount) return null;
  return <>
    {!wallets?.length && <p className="notice">{wallets
      ? "No Ethereum-style wallet found. Install one such as MetaMask, then reload this page." : "Looking for wallets…"}</p>}
    {wallets?.map((wallet) => <button key={wallet.name} className="btn primary big" type="button" disabled={Boolean(step)} onClick={() => void pay(wallet)}>
      {step || `${label} with ${wallet.name}`}
    </button>)}
    {message && <p className="notice" role="alert">{message}</p>}
  </>;
}
