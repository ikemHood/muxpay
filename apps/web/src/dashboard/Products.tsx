import { useState } from "react";
import type { FormEvent } from "react";
import { toUnits } from "@muxpay/sdk/amount";
import type { Product } from "@muxpay/sdk/types";
import { api, errorMessage } from "../api";
import { usd } from "../format";
import { storage } from "../storage";
import { Copy, Dialog, Spinner } from "../ui";
import type { Data } from "./Dashboard";

export const snippet = (productId: string) =>
  `<script src="${window.location.origin}/embed.js" data-product="${productId}"></script>`;

export const snippetKey = (merchantId: string) => `muxpay:snippet:${merchantId}`;

/** Opens the real checkout with the same script a merchant pastes into their site. */
function preview(product: string) {
  const muxpay = () => (window as { MuxPay?: { open: (options: { product: string }) => void } }).MuxPay;
  if (muxpay()) return muxpay()!.open({ product });
  const script = document.createElement("script");
  script.src = "/embed.js";
  script.onload = () => muxpay()?.open({ product });
  document.head.append(script);
}

export function ProductForm({ onCreated }: { onCreated: () => void }) {
  const [name, setName] = useState("");
  const [price, setPrice] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api<Product>("products", { name: name.trim(), description: description.trim() || undefined, priceUsd: toUnits(price) });
      onCreated();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return <form className="stack" onSubmit={create}>
    <label className="field">Product name
      <input value={name} onChange={(event) => setName(event.target.value)} maxLength={100} required placeholder="House blend, 250 g" />
    </label>
    <label className="field">Price in US dollars
      <input value={price} onChange={(event) => setPrice(event.target.value)} required inputMode="decimal"
        pattern="[0-9]{1,12}([.][0-9]{1,2})?" title="A price such as 14 or 14.50" placeholder="14.00" />
    </label>
    <label className="field">Description <small>Optional</small>
      <textarea value={description} onChange={(event) => setDescription(event.target.value)} maxLength={500} />
    </label>
    <button className="btn primary big" type="submit" disabled={busy}>{busy ? "Adding…" : "Add product"}</button>
    {error && <p className="notice" role="alert">{error}</p>}
  </form>;
}

export function Snippet({ productId, merchantId }: { productId: string; merchantId: string }) {
  return <div className="snippet">
    <pre tabIndex={0}><code>{snippet(productId)}</code></pre>
    <Copy className="btn dark" value={snippet(productId)} label="Copy snippet"
      onCopy={() => storage.set(snippetKey(merchantId), "1")} />
    <p className="hint">Add <code>data-reference="your order number"</code> to see it next to the payment.</p>
  </div>;
}

export function Products({ merchant, products, reloadProducts }: Data) {
  const [adding, setAdding] = useState(false);
  const [archiving, setArchiving] = useState<Product>();
  const [error, setError] = useState("");

  async function archive(product: Product) {
    setError("");
    try {
      await api(`products/${product.id}/archive`, {});
      setArchiving(undefined);
      reloadProducts();
    } catch (error) {
      setError(errorMessage(error));
    }
  }

  return <div className="stack page">
    <div className="row between">
      <h1>Products</h1>
      <button className="btn primary" type="button" onClick={() => setAdding(true)}>Add product</button>
    </div>
    {!products ? <Spinner label="Loading products…" /> : !products.length ? <div className="card empty">
      <h2>No products yet</h2>
      <p>Add a name and a price. You'll get one line of code that puts a payment button on your website.</p>
      <button className="btn dark" type="button" onClick={() => setAdding(true)}>Add your first product</button>
    </div> : <ul className="product-list">
      {products.map((product) => <li key={product.id} className="card">
        <div className="row between">
          <h2>{product.name}</h2>
          <strong className="price">{usd(product.priceUsd)}</strong>
        </div>
        {product.description && <p className="muted">{product.description}</p>}
        <p className="hint">Paste this where the button should appear on your site.</p>
        <Snippet productId={product.id} merchantId={merchant.id} />
        <div className="row">
          <button className="btn ghost" type="button" onClick={() => preview(product.id)}>Preview checkout</button>
          <button className="text-button quiet" type="button" onClick={() => { setError(""); setArchiving(product); }}>Archive</button>
        </div>
      </li>)}
    </ul>}
    {adding && <Dialog title="Add product" onClose={() => setAdding(false)}>
      <ProductForm onCreated={() => { setAdding(false); reloadProducts(); }} />
    </Dialog>}
    {archiving && <Dialog title={`Archive ${archiving.name}?`} onClose={() => setArchiving(undefined)}>
      <p>Its payment button will stop taking new orders. Past payments stay in your records.</p>
      <div className="row">
        <button className="btn danger" type="button" onClick={() => void archive(archiving)}>Archive product</button>
        <button className="btn ghost" type="button" onClick={() => setArchiving(undefined)}>Keep it</button>
      </div>
      {error && <p className="notice" role="alert">{error}</p>}
    </Dialog>}
  </div>;
}
