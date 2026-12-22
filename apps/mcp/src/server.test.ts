import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { expect, it } from "vitest";
import { fromUnits, toUnits } from "@muxpay/sdk/amount";
import { makeMcp } from "./server";

it("converts human amounts exactly", () => {
  expect(toUnits("9007199254740993.1234567")).toBe("90071992547409931234567");
  expect(fromUnits("90071992547409931234567")).toBe("9007199254740993.1234567");
  for (const invalid of ["0", "-1", "1e2", "0.00000001"]) expect(() => toUnits(invalid)).toThrow();
});

it("exposes only the active role's tools", async () => {
  const list = async (env: NodeJS.ProcessEnv) => {
    const server = makeMcp(env);
    const client = new Client({ name: "test", version: "1" });
    const [left, right] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(left);
      await client.connect(right);
      return (await client.listTools()).tools.map(({ name }) => name);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  };
  expect(await list({ MUXPAY_ROLE: "merchant", MUXPAY_URL: "http://localhost", MUXPAY_API_KEY: "test" }))
    .toEqual(["create_invoice", "get_invoice", "list_invoices", "refund_invoice", "check_conversion"]);
  expect(await list({
    MUXPAY_ROLE: "payer", AGENT_SECRET: Keypair.random().secret(),
    AGENT_WALLET_ID: StrKey.encodeContract(Buffer.alloc(32, 1)),
  })).toEqual(["wallet_status", "get_payment_terms", "pay_invoice"]);
});
