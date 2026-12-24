import type { ReactNode } from "react";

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
