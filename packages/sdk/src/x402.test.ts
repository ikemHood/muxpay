import { Keypair, StrKey, rpc } from "@stellar/stellar-sdk";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { expect, it, vi } from "vitest";
import { invoiceAddress } from "./index";
import { XLM } from "./stellar";
import { MuxStellarClient, STELLAR_NETWORK } from "./x402";

it("admits valid W terms while retaining upstream validation for other fields", async () => {
  const signer = createEd25519Signer(Keypair.random().secret(), STELLAR_NETWORK);
  const stock = new ExactStellarScheme(signer);
  const client = new MuxStellarClient(signer);
  const payTo = invoiceAddress(StrKey.encodeContract(Buffer.alloc(32, 1)), 42n);
  const terms = {
    scheme: "exact", network: STELLAR_NETWORK, payTo, asset: XLM, amount: "10",
    maxTimeoutSeconds: 30, extra: { areFeesSponsored: true },
  } as const;
  const latest = vi.spyOn(rpc.Server.prototype, "getLatestLedger").mockRejectedValue(new Error("Reached RPC"));
  try {
    await expect(stock.createPaymentPayload(2, terms)).rejects.toThrow("Invalid Stellar destination");
    await expect(client.createPaymentPayload(2, terms)).rejects.toThrow("Reached RPC");
    await expect(client.createPaymentPayload(2, { ...terms, amount: "0" })).rejects.toThrow("Invalid amount");
    await expect(client.createPaymentPayload(2, { ...terms, asset: payTo })).rejects.toThrow("Invalid Stellar asset");
  } finally {
    latest.mockRestore();
  }
});
