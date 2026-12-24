import type { LockedQuote } from "@muxpay/sdk/types";
import { quoted, quoteName } from "./options";

/** `selected` is a Stellar token, or "arc". `arc` is the price from Arc when that is on offer. */
export function MethodPicker({ quotes, arc, selected, disabled, onSelect }: {
  quotes: LockedQuote[]; arc?: string; selected?: string; disabled: boolean; onSelect: (method: string) => void;
}) {
  return <fieldset className="methods" disabled={disabled}>
    <legend>How do you want to pay?</legend>
    {quotes.map((quote) => <label key={quote.token}>
      <input type="radio" name="payment-method" checked={selected === quote.token}
        onChange={() => onSelect(quote.token)} />
      <span><b>{quoteName(quote)}</b><small>On Stellar</small></span>
      <span className="amount">{quoted(quote)}</span>
    </label>)}
    {arc && <label>
      <input type="radio" name="payment-method" checked={selected === "arc"} onChange={() => onSelect("arc")} />
      <span><b>USDC</b><small>From Arc</small></span>
      <span className="amount">{arc} USDC</span>
    </label>}
  </fieldset>;
}
