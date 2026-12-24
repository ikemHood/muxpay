import { DatabaseSync } from "node:sqlite";
import { Keypair, rpc } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseInvoiceAddress } from "@muxpay/sdk";
import { TESTNET_RPC, USDC, XLM } from "@muxpay/sdk/stellar";
import { createApi } from "./api";
import type { Config } from "./config";
import { paymentStatus, Store } from "./db";
import { makeRefunds } from "./refunds";

const vault = USDC;
const config: Config = { vault, dbPath: ":memory:", port: 8787, rpcUrl: TESTNET_RPC, acceptedTokens: [XLM, USDC], apiKey: "key" };
const payer = Keypair.random().publicKey();

describe("payment status", () => {
  it("covers unpaid, partial, paid, overpaid, refunded, and elapsed invoices", () => {
    expect(paymentStatus(100n, 0n)).toBe("pending");
    expect(paymentStatus(100n, 25n)).toBe("partial");
    expect(paymentStatus(100n, 100n)).toBe("paid");
    expect(paymentStatus(100n, 125n)).toBe("overpaid");
    expect(paymentStatus(100n, 125n, 125n)).toBe("refunded");
    expect(paymentStatus(100n, 50n, 0n, true)).toBe("expired");
    expect(paymentStatus(100n, 100n, 0n, true)).toBe("paid");
  });
});

describe("invoice API and persistence", () => {
  let database: DatabaseSync;
  let store: Store;
  const queue = vi.fn(async () => ({
    txHash: "refund-hash", amount: "10", token: XLM, to: payer, status: "pending" as const,
  }));
  let app: ReturnType<typeof createApi>;

  beforeEach(() => {
    database = new DatabaseSync(":memory:");
    store = new Store(database, vault, true);
    queue.mockClear();
    app = createApi(store, config, queue);
  });

  afterEach(() => { database.close(); vi.restoreAllMocks(); });

  function post(path: string, body: object, key = "key") {
    return app.request(path, {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("protects mutations and validates amounts, tokens, and IDs", async () => {
    expect((await post("/api/invoices", { amount: "1" }, "wrong")).status).toBe(401);
    for (const amount of [1, "0", "-1", "1e5", (2n ** 127n).toString()]) {
      expect((await post("/api/invoices", { amount })).status).toBe(400);
    }
    expect((await post("/api/invoices", { amount: "1", token: payer })).status).toBe(400);
    expect((await app.request("/api/invoices/99999999999999999999")).status).toBe(404);
    expect((await app.request("/api/health")).status).toBe(200);
  });

  it("creates checkout addresses, lists invoices, returns payment details, and passes refund requests", async () => {
    const response = await post("/api/invoices", { amount: "10", description: "Test invoice" });
    expect(response.status).toBe(201);
    const invoice = await response.json();
    expect(invoice).toMatchObject({ amount: "10", paidAmount: "0", token: XLM, status: "pending", metadata: {} });
    expect(parseInvoiceAddress(invoice.address)).toEqual({ vault, invoiceId: BigInt(invoice.id) });
    expect(invoice.payUri).toBe(`http://localhost/pay/${invoice.id}`);
    expect((await app.request("/api/invoices")).status).toBe(401);
    expect(await (await app.request("/api/invoices", { headers: { Authorization: "Bearer key" } })).json()).toEqual([invoice]);
    expect(await (await app.request(`/api/invoices/${invoice.id}`)).json()).toEqual({ ...invoice, payments: [], refunds: [], conversions: [], crossChain: [], refundableAmount: "0", merchantName: "Demo merchant", vault });
    expect((await post(`/api/invoices/${invoice.id}/refund`, { amount: "10" })).status).toBe(202);
    expect(queue).toHaveBeenCalledWith(invoice.id, "10", undefined);
  });

  it("persists USD quotes, credits mixed payments once, and excludes transfers after expiry", async () => {
    const quotes = [
      { token: XLM, label: "XLM", decimals: 7, amount: "400" },
      { token: USDC, label: "USDC", decimals: 7, amount: "50" },
    ];
    const lockQuotes = vi.fn(async () => quotes);
    app = createApi(store, config, queue, {
      lockQuotes,
      guardStatus: vi.fn(), balances: vi.fn(), sweep: vi.fn(), isSubmitting: vi.fn(), balance: vi.fn(),
    });
    const response = await post("/api/invoices", { currency: "USD", amountUsd: "100", expiresInSec: 60 });
    expect(response.status).toBe(201);
    const invoice = await response.json();
    expect(invoice).toMatchObject({ currency: "USD", amountUsd: "100", quotes, dueQuotes: quotes });
    const payment = { txHash: "hash", ledger: 10, from: payer, to: vault, toMuxedId: BigInt(invoice.id), asset: "native" };
    const closed = new Date().toISOString();
    store.transaction(() => {
      store.payments.record({ ...payment, token: XLM, amount: 200n }, "one", closed);
      store.payments.record({ ...payment, token: XLM, amount: 200n }, "one", closed);
      store.payments.record({ ...payment, token: USDC, amount: 25n }, "late", new Date(invoice.expiresAt).toISOString());
    });
    const path = `/api/invoices/${invoice.id}`;
    expect(await (await app.request(path)).json()).toMatchObject({
      status: "partial", paidAmount: "50", quotes,
      dueQuotes: [{ ...quotes[0], amount: "200" }, { ...quotes[1], amount: "25" }],
    });
    store.transaction(() => store.payments.record({ ...payment, token: USDC, amount: 25n }, "two", closed));
    expect(await (await app.request(path)).json()).toMatchObject({ status: "paid", paidAmount: "100", quotes, dueQuotes: [] });
    expect(lockQuotes).toHaveBeenCalledExactlyOnceWith("100");
  });

  it("prevents refunding a second payer's contribution to the original payer", async () => {
    const refundConfig = { ...config, operator: Keypair.random() };
    const { id } = store.invoices.create("100", XLM, "", 3600);
    const closed = new Date().toISOString();
    const payment = { txHash: "hash", ledger: 10, from: payer, to: vault, toMuxedId: BigInt(id), asset: "native", token: XLM };
    store.payments.record({ ...payment, amount: 1n }, "first", closed);
    store.payments.record({ ...payment, amount: 99n, from: Keypair.random().publicKey() }, "second", closed);
    const { queue } = makeRefunds(new rpc.Server(TESTNET_RPC), store, refundConfig);
    await expect(queue(id)).rejects.toThrow("Refund amount exceeds what the original payer contributed");
    expect(store.refunds.balance(store.invoices.get(id)!)).toEqual({ originalPayer: payer, remaining: 1n });
  });

  it("deduplicates events, records wrong tokens, and persists payment webhooks with the cursor", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { id } = store.invoices.create("100", XLM, "", 3600);
    const payment = { txHash: "hash", ledger: 10, from: payer, to: vault, toMuxedId: BigInt(id), asset: "native" };
    const closed = new Date().toISOString();
    store.transaction(() => {
      store.payments.record({ ...payment, amount: 100n, token: USDC }, "wrong-token", closed);
      store.payments.record({ ...payment, amount: 25n, token: XLM }, "part", closed);
      store.payments.record({ ...payment, amount: 25n, token: XLM }, "part", closed);
      store.payments.record({ ...payment, amount: 75n, token: XLM }, "rest", closed);
      store.payments.record({ ...payment, amount: 1n, token: XLM }, "extra", closed);
      store.cursors.save({ ledger: 10, token: "cursor" });
    });
    expect(store.invoices.get(id)).toMatchObject({ status: "overpaid", paidAmount: "101" });
    expect(store.payments.list(id)).toHaveLength(4);
    expect(store.cursors.get()).toEqual({ ledger: 10, token: "cursor" });
    expect(store.webhooks.due().map(({ body }) => JSON.parse(body).type))
      .toEqual(["invoice.partially_paid", "invoice.paid", "invoice.overpaid"]);
  });
});
