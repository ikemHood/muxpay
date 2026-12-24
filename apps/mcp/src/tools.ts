import { z } from "zod";
import { StrKey } from "@stellar/stellar-sdk";

// Inputs and annotations the merchant and payer tools share.
export const asset = z.string().refine((token) => StrKey.isValidContract(token), "Supply a Stellar token contract ID");
export const amount = z.string().max(48).describe("Decimal amount in human units, for example 12.50");
export const readOnly = { readOnlyHint: true, destructiveHint: false };
export const writes = { readOnlyHint: false, destructiveHint: true };

function output(data: object) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

/** Runs a tool and reports a failure as its result, so the agent can read the reason. */
export async function tool(work: () => Promise<object>) {
  try {
    return output(await work());
  } catch (error) {
    const message = error instanceof Error ? error.message : "Request failed";
    return { ...output({ error: message }), isError: true };
  }
}
