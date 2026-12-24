import { DatabaseSync } from "node:sqlite";
import { Keypair, nativeToScVal, Networks, rpc, scValToNative, Transaction } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TransferEvent } from "@muxpay/sdk";
import { ARC_DOMAIN, ARC_TOKEN_MESSENGER, bytesToHex, CCTP_FORWARDER } from "@muxpay/sdk/cctp";
import { delivery } from "../../../packages/sdk/src/cctp.fixture";
import { TESTNET_RPC, USDC, XLM } from "@muxpay/sdk/stellar";
import { createApi } from "./api";
import type { Config } from "./config";
import { makeConversions } from "./conversions";
import { deliveredInvoice, makeCrossChain } from "./crosschain";
import { Store } from "./db";

const { vault } = delivery;
const settlement = Keypair.random().publicKey();
const payer = Keypair.random().publicKey();
const config: Config = { vault, dbPath: ":memory:", port: 1, rpcUrl: TESTNET_RPC, acceptedTokens: [XLM, USDC], apiKey: "key" };
const quotes = [
  { token: XLM, label: "XLM", decimals: 7, amount: "400" }, { token: USDC, label: "Circle USDC", decimals: 7, amount: "50" },
];
const transaction = new Transaction(delivery.envelope, Networks.TESTNET);
const event: TransferEvent = {
  txHash: delivery.txHash, ledger: delivery.ledger, from: CCTP_FORWARDER, to: vault, amount: delivery.amount, token: USDC, asset: "USDC",
};
const found = { status: "SUCCESS", envelopeXdr: transaction.toEnvelope() };

let database: DatabaseSync;
let store: Store;
const server = new rpc.Server(TESTNET_RPC);
const getTransaction = vi.spyOn(server, "getTransaction");

beforeEach(() => {
  database = new DatabaseSync(":memory:");
  store = new Store(database, vault, false, [XLM]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
/** Arc's answer to a receipt lookup. */
const arc = (result: unknown) => vi.fn(async (..._args: unknown[]) => Response.json({ result }));
const burned = { status: "0x1", logs: [{ address: ARC_TOKEN_MESSENGER.toLowerCase() }] };
afterEach(() => { database.close(); getTransaction.mockReset(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("cross-chain payments", () => {
  it("credits only the invoice inside the attested message", async () => {
    getTransaction.mockResolvedValue(found as never);
    expect(await deliveredInvoice(server, vault, event)).toBe(delivery.invoiceId);
    expect(await deliveredInvoice(server, USDC, event)).toBeUndefined();
    expect(await deliveredInvoice(server, vault, { ...event, amount: 1n })).toBeUndefined();
  });

  it("retries when the transaction is not available yet and skips it once out of history", async () => {
    getTransaction.mockResolvedValue({ status: "NOT_FOUND", oldestLedger: 1 } as never);
    await expect(deliveredInvoice(server, vault, event)).rejects.toThrow("not available yet");
    getTransaction.mockResolvedValue({ status: "NOT_FOUND", oldestLedger: delivery.ledger + 1 } as never);
    expect(await deliveredInvoice(server, vault, event)).toBeUndefined();
  });

  it("treats the CCTP rounding remainder as paid, but not a real overpayment", () => {
    const locked = [{ token: USDC, label: "Circle USDC", decimals: 7, amount: "5001121" }];
    const pay = (amount: bigint) => {
      const { id } = store.invoices.create("5000000", XLM, "", 3600, locked);
      store.payments.record({ ...event, amount, toMuxedId: BigInt(id) }, id, new Date().toISOString());
      return store.invoices.get(id)!;
    };
    expect(pay(5_001_130n)).toMatchObject({ status: "paid", paidAmount: "5000000" });
    expect(pay(5_002_000n).status).toBe("overpaid");
  });

  it("never refunds to Circle's forwarder", () => {
    const { id } = store.invoices.create("100", USDC, "", 3600);
    store.payments.record({ ...event, amount: 100n, toMuxedId: BigInt(id) }, "one", new Date().toISOString());
    expect(store.invoices.get(id)!.status).toBe("paid");
    expect(store.refunds.balance(store.invoices.get(id)!)).toEqual({ originalPayer: undefined, remaining: 0n });
    const usd = store.invoices.create("100", XLM, "", 3600, quotes).id;
    store.payments.record({ ...event, amount: 50n, toMuxedId: BigInt(usd) }, "two", new Date().toISOString());
    expect(store.refunds.options(usd, true)).toMatchObject([{ eventId: "two", unavailable: "cross_chain" }]);
  });

  it("only gives a slot to a real burn, so made-up hashes cannot block customers", async () => {
    const relay = makeCrossChain(server, store, Keypair.random());
    const { id } = store.invoices.create("100", USDC, "", 3600);
    const hash = (byte: string) => `0x${byte.repeat(32)}`;
    vi.stubGlobal("fetch", arc(null));
    await expect(relay.register(id, ARC_DOMAIN, hash("01"))).rejects.toMatchObject({ status: 404 });
    expect(store.transfers.list(id)).toEqual([]);
    for (const [byte, receipt] of [["02", { ...burned, status: "0x0" }], ["03", { status: "0x1", logs: [] }]] as const) {
      vi.stubGlobal("fetch", arc(receipt));
      expect(await relay.register(id, ARC_DOMAIN, hash(byte))).toMatchObject({ status: "failed" });
    }
    expect(store.transfers.countOpen()).toBe(0);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Arc is down"); }));
    expect(await relay.register(id, ARC_DOMAIN, hash("04"))).toMatchObject({ status: "attesting" });
  });

  it("lets payers register transfers without the API key but nothing else", async () => {
    vi.stubGlobal("fetch", arc(burned));
    const relay = makeCrossChain(server, store, Keypair.random());
    const app = createApi(store, config, vi.fn(), undefined, undefined, relay);
    const post = (path: string, body: object) => app.request(path, { method: "POST", body: JSON.stringify(body) });
    const first = store.invoices.create("100", USDC, "", 3600).id;
    const second = store.invoices.create("100", USDC, "", 3600).id;
    const body = { sourceDomain: ARC_DOMAIN, burnTxHash: `0x${"ab".repeat(32)}` };
    for (const path of ["/api/invoices", `/api/invoices/${first}/refund`, "/api/sweep"]) {
      expect((await post(path, { amount: "1" })).status).toBe(401);
    }
    expect((await post(`/api/invoices/${first}/crosschain`, { ...body, burnTxHash: "0x12" })).status).toBe(400);
    expect((await post(`/api/invoices/${first}/crosschain`, { ...body, sourceDomain: 1 })).status).toBe(400);
    expect((await post("/api/invoices/123/crosschain", body)).status).toBe(404);
    // Claiming someone else's burn first must not block the real invoice.
    for (const id of [second, first, first]) {
      const response = await post(`/api/invoices/${id}/crosschain`, body);
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ ...body, status: "attesting" });
    }
    expect(store.transfers.countOpen()).toBe(2);
    expect(store.transfers.list(first)).toHaveLength(1);
    expect((await createApi(store, config, vi.fn()).request(`/api/invoices/${first}/crosschain`, { method: "POST", body: "{}" })).status).toBe(503);
  });

  it("does not deliver a transfer that pays a different invoice", async () => {
    const operation = transaction.operations[0];
    if (operation.type !== "invokeHostFunction" || operation.func.type !== "hostFunctionTypeInvokeContract") throw new Error("Bad fixture");
    const message = bytesToHex(new Uint8Array(scValToNative(operation.func.invokeContract.args[0])));
    const { id } = store.invoices.create("100", USDC, "", 3600);
    const relay = makeCrossChain(server, store, Keypair.random());
    vi.stubGlobal("fetch", arc(burned));
    await relay.register(id, ARC_DOMAIN, `0x${"ab".repeat(32)}`);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ messages: [{ status: "complete", message, attestation: "0x00" }] })));
    await relay.processPending();
    expect(store.transfers.list(id)).toMatchObject([{ status: "failed", error: "This transfer does not pay this invoice" }]);
  });
});

describe("automatic conversion", () => {
  const pay = (id: string, token: string, amount: bigint, key = "event") => store.transaction(() =>
    store.payments.record({ ...event, from: payer, token, amount, toMuxedId: BigInt(id), txHash: key }, key, new Date().toISOString()));

  it("queues volatile payments on USD invoices only, once each", () => {
    const usd = store.invoices.create("100", XLM, "", 3600, quotes).id;
    const token = store.invoices.create("100", XLM, "", 3600).id;
    pay(usd, XLM, 200n);
    pay(usd, XLM, 200n);
    pay(usd, USDC, 25n, "stable");
    pay(token, XLM, 100n, "token");
    expect(store.conversions.list(usd)).toEqual([{ paymentTxHash: "event", token: XLM, amount: "200", status: "pending" }]);
    expect(store.conversions.list(token)).toEqual([]);
  });

  it("waits for a fair price, then converts", async () => {
    vi.useFakeTimers();
    const { id } = store.invoices.create("100", XLM, "", 3600, quotes);
    pay(id, XLM, 400n);
    const sweep = vi.fn().mockResolvedValueOnce({ reason: "PoolPriceDeviates" });
    const work = makeConversions(server, store, { sweep, balance: vi.fn(async () => 400n) }, settlement);
    await work();
    await work();
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(store.conversions.list(id)).toMatchObject([{ status: "pending", reason: "PoolPriceDeviates" }]);
    vi.advanceTimersByTime(30_000);
    sweep.mockImplementationOnce(async (_vault, _token, _amount, _route, _preview, onSigned) => { onSigned("hash", 1); return { txHash: "hash" }; });
    getTransaction.mockResolvedValue({ status: "SUCCESS", returnValue: nativeToScVal(49n, { type: "i128" }) } as never);
    await work();
    expect(sweep.mock.calls[1].slice(0, 4)).toEqual([vault, XLM, "400", "demo"]);
    expect(store.conversions.list(id)).toEqual([{
      paymentTxHash: "event", token: XLM, amount: "400", status: "succeeded", txHash: "hash", amountOut: "49", outputToken: settlement,
    }]);
  });

  it("settles a signed conversion after a restart instead of converting twice", async () => {
    const { id } = store.invoices.create("100", XLM, "", 3600, quotes);
    pay(id, XLM, 400n);
    store.conversions.sign("event", "hash", 100);
    const sweep = vi.fn();
    const work = makeConversions(server, store, { sweep, balance: vi.fn(async () => 400n) }, settlement);
    getTransaction.mockResolvedValue({ status: "NOT_FOUND", oldestLedgerCloseTime: 1, latestLedgerCloseTime: 99 } as never);
    await work();
    expect(store.conversions.next()?.txHash).toBe("hash");
    getTransaction.mockResolvedValue({ status: "SUCCESS", returnValue: nativeToScVal(49n, { type: "i128" }) } as never);
    await work();
    await work();
    expect(sweep).not.toHaveBeenCalled();
    expect(store.conversions.list(id)).toMatchObject([{ status: "succeeded", amountOut: "49" }]);
  });

  it("skips payments the merchant already converted", async () => {
    const { id } = store.invoices.create("100", XLM, "", 3600, quotes);
    pay(id, XLM, 400n);
    const sweep = vi.fn();
    await makeConversions(server, store, { sweep, balance: vi.fn(async () => 0n) }, settlement)();
    expect(sweep).not.toHaveBeenCalled();
    expect(store.conversions.list(id)).toMatchObject([{ status: "skipped", reason: "ConvertedManually" }]);
  });

  it("counts a withdrawal against the oldest payment, not the next customer's", async () => {
    vi.useFakeTimers();
    const [first, second] = [0, 1].map(() => store.invoices.create("100", XLM, "", 3600, quotes).id);
    pay(first, XLM, 400n, "a");
    pay(second, XLM, 400n, "b");
    let balance = 400n;
    const sweep = vi.fn(async (...args: unknown[]) => {
      (args[5] as (hash: string, expires: number) => void)("hash", 1);
      balance -= 400n;
      return { txHash: "hash" } as never;
    });
    getTransaction.mockResolvedValue({ status: "SUCCESS", returnValue: nativeToScVal(49n, { type: "i128" }) } as never);
    const work = makeConversions(server, store, { sweep, balance: async () => balance }, settlement);
    await work();
    expect(store.conversions.list(first)).toMatchObject([{ status: "pending", reason: "BalanceShort" }]);
    await work();
    vi.advanceTimersByTime(30_000);
    await work();
    expect(store.conversions.list(first)).toMatchObject([{ status: "skipped", reason: "ConvertedManually" }]);
    expect(store.conversions.list(second)).toMatchObject([{ status: "succeeded", amountOut: "49" }]);
    expect(sweep).toHaveBeenCalledTimes(1);
  });
});
