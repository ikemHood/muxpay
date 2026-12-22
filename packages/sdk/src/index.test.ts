import { Address, Asset, Contract, Keypair, Networks, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { rpc } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeTransferEvent, invoiceAddress, parseInvoiceAddress, signWebhook, verifyWebhook } from "./index";
import { XLM, USDC } from "./stellar";

const vault = USDC;
const sender = Keypair.random().publicKey();
const amount = 2n ** 90n;

function event(value: xdr.ScVal): rpc.Api.EventResponse {
  return {
    id: "test-event", type: "contract", ledger: 42, txHash: "test-hash",
    ledgerClosedAt: "2026-12-15T00:00:00Z", transactionIndex: 1, operationIndex: 1,
    contractId: new Contract(XLM),
    topic: [
      nativeToScVal("transfer", { type: "symbol" }),
      new Address(sender).toScVal(),
      new Address(vault).toScVal(),
      nativeToScVal("native", { type: "string" }),
    ],
    value,
  };
}

function field(name: string, value: xdr.ScVal) {
  return new xdr.ScMapEntry({ key: nativeToScVal(name, { type: "symbol" }), val: value });
}

describe("invoice addresses", () => {
  it("uses the native asset contract on testnet", () => {
    expect(XLM).toBe(Asset.native().contractId(Networks.TESTNET));
  });

  it.each([0n, 42n, 2n ** 64n - 1n])("round trips ID %s as a W address", (id) => {
    const address = invoiceAddress(vault, id);
    expect(address).toMatch(/^W/);
    expect(parseInvoiceAddress(address)).toEqual({ vault, invoiceId: id });
  });

  it("rejects invalid IDs and address types", () => {
    expect(() => invoiceAddress(vault, -1n)).toThrow(RangeError);
    expect(() => invoiceAddress(vault, 2n ** 64n)).toThrow(RangeError);
    expect(() => invoiceAddress(sender, 1n)).toThrow();
    expect(() => parseInvoiceAddress(vault)).toThrow();
  });
});

describe("transfer events", () => {
  it("decodes muxed amounts and IDs without losing precision", () => {
    const toMuxedId = 2n ** 63n;
    const value = xdr.ScVal.scvMap([
      field("amount", nativeToScVal(amount, { type: "i128" })),
      field("to_muxed_id", nativeToScVal(toMuxedId, { type: "u64" })),
    ]);
    expect(decodeTransferEvent(event(value))).toEqual({
      txHash: "test-hash", ledger: 42, from: sender, to: vault, toMuxedId, amount, token: XLM, asset: "native",
    });
  });

  it("decodes plain transfers and ignores unrelated or invalid events", () => {
    const plain = event(nativeToScVal(-42n, { type: "i128" }));
    expect(decodeTransferEvent(plain)).toMatchObject({ amount: -42n, toMuxedId: undefined });
    expect(decodeTransferEvent({ ...plain, topic: [] })).toBeNull();
    expect(decodeTransferEvent(event(nativeToScVal(42n, { type: "u64" })))).toBeNull();
    const fromMuxedOnly = xdr.ScVal.scvMap([
      field("amount", nativeToScVal(1n, { type: "i128" })),
      field("from_muxed_id", nativeToScVal(0n, { type: "u64" })),
    ]);
    expect(decodeTransferEvent(event(fromMuxedOnly))).toMatchObject({ amount: 1n, toMuxedId: undefined });
  });
});

describe("signed webhooks", () => {
  afterEach(() => vi.useRealTimers());

  it("checks the raw body, timestamp, and secret", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_797_350_400_000);
    const body = '{"type":"invoice.paid"}';
    const signature = signWebhook("test-key", body);
    expect(signature).toMatch(/^t=1797350400,v1=[0-9a-f]{64}$/);
    expect(verifyWebhook("test-key", body, signature)).toBe(true);
    expect(verifyWebhook("test-key", body + "\n", signature)).toBe(false);
    expect(verifyWebhook("wrong-key", body, signature)).toBe(false);
    expect(verifyWebhook("test-key", body, "v1=bad")).toBe(false);
    vi.advanceTimersByTime(301_000);
    expect(verifyWebhook("test-key", body, signature)).toBe(false);
  });
});
