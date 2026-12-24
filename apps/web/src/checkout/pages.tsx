import { useEffect, useState } from "react";
import { api, ApiError, errorMessage } from "../api";
import { usd } from "../format";
import type { InvoiceDetail, PublicProduct } from "@muxpay/sdk/types";
import { navigate } from "../router";
import { storage } from "../storage";
import { Spinner } from "../ui";
import { Checkout, Shell } from "./Checkout";
import "./checkout.css";

/** Messages for embed.js on the merchant's page. They carry no secrets and only drive the interface. */
function tell(type: "ready" | "paid" | "close", invoiceId?: string) {
  if (window.parent !== window) window.parent.postMessage({ source: "muxpay", type, invoiceId }, "*");
}

const startCheckout = (productId: string) =>
  api<{ invoiceId: string }>(`public/products/${encodeURIComponent(productId)}/checkout`, {});

export function PayPage({ id }: { id: string }) {
  const query = new URLSearchParams(window.location.search);
  const popup = query.has("window");

  useEffect(() => { document.title = "Checkout | MuxPay"; }, []);

  async function restart() {
    const { productId } = await api<InvoiceDetail>(`invoices/${id}`);
    if (!productId) return window.location.reload();
    navigate(`/pay/${(await startCheckout(productId)).invoiceId}`, true);
  }

  return <main className="pay-page">
    <Checkout id={id} initialMethod={query.get("method") ?? ""}
      onDone={popup ? () => window.close() : undefined}
      onRestart={() => void restart().catch(() => window.location.reload())} />
  </main>;
}

/** Reopening the button continues an unfinished order, so a customer is never asked to pay it twice. */
async function openOrder(productId: string) {
  const key = `muxpay:checkout:${productId}`;
  const saved = storage.get(key);
  if (saved) {
    const order = await api<InvoiceDetail>(`invoices/${saved}`).catch(() => undefined);
    if (order?.productId === productId) {
      const open = (order.status === "pending" || order.status === "partial") && order.expiresAt - Date.now() > 5 * 60_000;
      const inFlight = order.status !== "refunded" && storage.get(`muxpay:burn:${saved}`);
      if (open || inFlight || order.status === "paid" || order.status === "overpaid") return saved;
    }
  }
  const { invoiceId } = await startCheckout(productId);
  storage.set(key, invoiceId);
  return invoiceId;
}

export function EmbedPage({ productId }: { productId: string }) {
  const [product, setProduct] = useState<PublicProduct>();
  const [id, setId] = useState("");
  const [error, setError] = useState("");
  const [round, setRound] = useState(0);
  const forget = () => storage.remove(`muxpay:checkout:${productId}`);

  useEffect(() => {
    document.title = "Checkout | MuxPay";
    tell("ready");
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") tell("close"); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, []);

  useEffect(() => {
    let active = true;
    setError("");
    setId("");
    (async () => {
      const found = await api<PublicProduct>(`public/products/${encodeURIComponent(productId)}`);
      if (!active) return;
      setProduct(found);
      const invoiceId = await openOrder(productId);
      if (active) setId(invoiceId);
    })().catch((error) => {
      if (!active) return;
      setError(error instanceof ApiError && error.status === 404 ? "This product is no longer available."
        : error instanceof ApiError && error.status === 429 ? "Too many checkouts just now. Wait a minute and try again."
        : errorMessage(error));
    });
    return () => { active = false; };
  }, [productId, round]);

  return <main className="embed-page">
    {id ? <Checkout key={id} id={id}
      onPaid={() => { tell("paid", id); forget(); }}
      onDone={window.parent !== window ? () => tell("close") : undefined}
      onRestart={() => { forget(); setRound(round + 1); }} />
      : <Shell merchant={product?.merchantName} title={product?.name} price={product && usd(product.priceUsd)}>
        {error ? <><p className="notice" role="alert">{error}</p>
          <button className="btn ghost" type="button" onClick={() => setRound(round + 1)}>Try again</button></>
          : <Spinner label="Preparing your checkout…" />}
      </Shell>}
  </main>;
}
