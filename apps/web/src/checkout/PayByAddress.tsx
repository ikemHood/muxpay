import { XLM } from "@muxpay/sdk/network";
import { Copy } from "../ui";
import { useQrCode } from "./hooks";

/** For customers whose wallet does not connect to websites. */
export function PayByAddress({ address, token, owed }: { address: string; token: string; owed: string }) {
  const qr = useQrCode(address);
  return <details className="by-address">
    <summary>Pay by address instead</summary>
    <div>
      <p className="hint">Send exactly {owed} on Stellar testnet. Your wallet must support W addresses.</p>
      {qr && <img src={qr} width="160" height="160" alt="QR code of the payment address" />}
      <code>{address}</code>
      <Copy value={address} label="Copy address" />
      {token !== XLM && <details><summary>Token contract</summary><code>{token}</code></details>}
    </div>
  </details>;
}
