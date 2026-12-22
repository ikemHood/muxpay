import { StrKey } from "@stellar/stellar-sdk";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import type { PaymentRequirements } from "@x402/core/types";
import { parseInvoiceAddress } from "./index";

export const STELLAR_NETWORK = "stellar:testnet";

export class MuxStellarClient extends ExactStellarScheme {
  constructor(...args: ConstructorParameters<typeof ExactStellarScheme>) {
    super(...args);
    // x402 2.35.0 dispatches its TypeScript-private validator at runtime.
    const validate: (terms: PaymentRequirements) => void = Reflect.get(this, "validateCreateAndSignPaymentInput");
    Object.defineProperty(this, "validateCreateAndSignPaymentInput", {
      value: (terms: PaymentRequirements) => {
        const payTo = StrKey.isValidMuxedContract(terms.payTo) ? parseInvoiceAddress(terms.payTo).vault : terms.payTo;
        validate.call(this, { ...terms, payTo });
      },
    });
  }
}
