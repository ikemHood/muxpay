import { scValToNative, Networks, Transaction } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { ARC_DOMAIN, forwarderBytes32, invoiceHook, parseCctpMessage, STELLAR_DOMAIN, toCctpUnits } from "./cctp";
import { delivery } from "./cctp.fixture";

const operation = new Transaction(delivery.envelope, Networks.TESTNET).operations[0];
if (operation.type !== "invokeHostFunction" || operation.func.type !== "hostFunctionTypeInvokeContract") throw new Error("Bad fixture");
const message = new Uint8Array(scValToNative(operation.func.invokeContract.args[0]));

describe("CCTP messages", () => {
  it("reads a message Circle attested and rebuilds its hook", () => {
    const parsed = parseCctpMessage(message);
    expect(parsed).toMatchObject({
      sourceDomain: ARC_DOMAIN, destinationDomain: STELLAR_DOMAIN, minted: delivery.amount,
      mintRecipient: forwarderBytes32, destinationCaller: forwarderBytes32,
      forwardRecipient: delivery.vault, invoiceId: delivery.invoiceId,
    });
    const hook = invoiceHook(delivery.vault, delivery.invoiceId);
    expect(message.slice(-hook.length)).toEqual(hook);
  });

  it("reports no invoice without the eight-byte trailer and rejects malformed input", () => {
    expect(parseCctpMessage(message.slice(0, -8)).invoiceId).toBeUndefined();
    expect(parseCctpMessage(message.slice(0, -1)).invoiceId).toBeUndefined();
    expect(() => parseCctpMessage(message.slice(0, 300))).toThrow();
    expect(() => parseCctpMessage(message.slice(0, -20))).toThrow();
    expect(() => invoiceHook("GABC", 1n)).toThrow();
  });

  it("rounds up so six-decimal payments cover seven-decimal invoices", () => {
    expect(toCctpUnits(5_001_059n)).toBe(500_106n);
    expect(toCctpUnits(5_000_000n)).toBe(500_000n);
  });
});
