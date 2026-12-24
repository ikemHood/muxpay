import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Account, Keypair, nativeToScVal, rpc, scValToNative, StrKey, Transaction, Networks, xdr } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contractAddress, TESTNET_RPC, USDC, XLM } from "@muxpay/sdk/stellar";
import { createApi } from "./api";
import type { Config } from "./config";
import { Store } from "./db";
import { servePages } from "./pages";
import { makeRefunds } from "./refunds";
import { makeVaultWorker, makeLock } from "./vaults";
import { makeWatcher } from "./watcher";

const contract = (byte: number) => StrKey.encodeContract(Buffer.alloc(32, byte));
const vault = contract(1);
const operator = Keypair.random();
const relayer = Keypair.random();
const payer = Keypair.random().publicKey();
const config: Config = {
  vault, dbPath: ":memory:", port: 8787, rpcUrl: TESTNET_RPC, acceptedTokens: [XLM, USDC], apiKey: "key", operator,
  vaultDeploy: { wasmHash: "ab".repeat(32), router: contract(2) },
  treasury: { guard: contract(3), settlement: contract(4), tokenKeys: {} },
};
const origin = "http://localhost";
const quotes = [{ token: XLM, label: "XLM", decimals: 7, amount: "400" }];

let database: DatabaseSync;
let store: Store;
let server: rpc.Server;
let app: ReturnType<typeof createApi>;
const treasury = {
  lockQuotes: vi.fn(async () => quotes), guardStatus: vi.fn(), isSubmitting: vi.fn(), balance: vi.fn(),
  balances: vi.fn(async (_vault: string) => ({ settlement: contract(4), balances: [] })),
  sweep: vi.fn(async (..._args: unknown[]) => ({ txHash: "swept" }) as never),
};

beforeEach(() => {
  database = new DatabaseSync(":memory:");
  store = new Store(database, vault, true, [XLM]);
  server = new rpc.Server(TESTNET_RPC);
  app = createApi(store, config, makeRefunds(server, store, config).queue, treasury);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { database.close(); vi.restoreAllMocks(); vi.clearAllMocks(); vi.useRealTimers(); });

function post(path: string, body?: object, headers: Record<string, string> = {}) {
  return app.request(path, { method: "POST", headers: { Origin: origin, ...headers }, body: body && JSON.stringify(body) });
}

const sign = (key: Keypair, message: string) =>
  Buffer.from(key.sign(createHash("sha256").update(`Stellar Signed Message:\n${message}`).digest())).toString("base64");
const challenge = async (key: Keypair) =>
  await (await app.request(`/api/auth/challenge?address=${key.publicKey()}`)).json() as { nonce: string; message: string };

async function signIn(key = Keypair.random()) {
  const { nonce, message } = await challenge(key);
  const response = await post("/api/auth/verify", { nonce, signature: sign(key, message) });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")!.split(";")[0];
  return { key, id: (await response.json()).id as string, cookie: { Cookie: cookie } };
}

/** A signed-in merchant whose vault has been deployed. */
async function merchant(byte: number, name = `Shop ${byte}`) {
  const account = await signIn();
  expect((await post("/api/me", { name }, account.cookie)).status).toBe(200);
  store.vaults.ready(account.id, contract(byte), 100);
  return { ...account, vault: contract(byte) };
}

function pay(id: string, to: string, amount = 100n, token = XLM, key = `${id}-${amount}`) {
  store.payments.record({ txHash: key, ledger: 200, from: payer, to, toMuxedId: BigInt(id), amount, token, asset: "native" },
    key, new Date().toISOString());
}

describe("sign-in", () => {
  it("creates a session from a SEP-53 signature, once per challenge", async () => {
    const key = Keypair.random();
    const { nonce, message } = await challenge(key);
    expect(message).toContain(key.publicKey());
    const body = { nonce, signature: sign(key, message) };
    const response = await post("/api/auth/verify", body);
    expect(await response.json()).toMatchObject({ address: key.publicKey(), name: "", vaultStatus: "none", hasApiKey: false });
    const cookie = response.headers.get("set-cookie")!;
    expect(cookie).toMatch(/muxpay_session=[\w-]{43};/);
    for (const attribute of ["HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=604800"]) expect(cookie).toContain(attribute);
    expect(cookie).not.toContain("Secure");
    expect(database.prepare("SELECT token_hash FROM sessions").get()!.token_hash).not.toBe(cookie.split(/[=;]/)[1]);
    expect((await post("/api/auth/verify", body)).status).toBe(401);
  });

  it("rejects other signers, raw signatures, expired challenges and other origins", async () => {
    const key = Keypair.random();
    for (const signature of [(m: string) => sign(Keypair.random(), m), (m: string) => Buffer.from(key.sign(Buffer.from(m))).toString("base64")]) {
      const { nonce, message } = await challenge(key);
      expect((await post("/api/auth/verify", { nonce, signature: signature(message) })).status).toBe(401);
      // The failed attempt used up the challenge.
      expect((await post("/api/auth/verify", { nonce, signature: sign(key, message) })).status).toBe(401);
    }
    vi.useFakeTimers();
    const { nonce, message } = await challenge(key);
    vi.advanceTimersByTime(5 * 60_000);
    expect((await post("/api/auth/verify", { nonce, signature: sign(key, message) })).status).toBe(401);
    expect((await post("/api/auth/verify", {}, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await app.request("/api/auth/challenge?address=nope")).status).toBe(400);
  });

  it("requires our own origin for cookie writes and marks https cookies secure", async () => {
    const { cookie } = await signIn();
    const write = (headers: Record<string, string>) => app.request("/api/products",
      { method: "POST", headers: { ...cookie, ...headers }, body: JSON.stringify({ name: "A", priceUsd: "1" }) });
    expect((await write({})).status).toBe(403);
    expect((await write({ Origin: "https://evil.example" })).status).toBe(403);
    expect((await write({ Origin: "null" })).status).toBe(403);
    expect((await write({ Origin: origin })).status).toBe(201);
    // The Vite dev proxy passes the browser's Host through (changeOrigin: false).
    expect((await write({ Origin: "http://localhost:5173", Host: "localhost:5173" })).status).toBe(201);
    expect((await write({ Origin: "http://localhost:5173", Host: "127.0.0.1:8787" })).status).toBe(403);

    const key = Keypair.random();
    const { nonce, message } = await challenge(key);
    const secure = await post("/api/auth/verify", { nonce, signature: sign(key, message) },
      { Origin: "https://pay.example", Host: "pay.example" });
    expect(secure.headers.get("set-cookie")).toContain("Secure");
  });

  it("ends the session on logout and after seven days", async () => {
    const first = await signIn();
    expect((await post("/api/auth/logout", undefined, first.cookie)).status).toBe(204);
    expect((await app.request("/api/me", { headers: first.cookie })).status).toBe(401);
    const second = await signIn();
    vi.useFakeTimers();
    vi.advanceTimersByTime(7 * 86_400_000);
    expect((await app.request("/api/me", { headers: second.cookie })).status).toBe(401);
  });

  it("shows a new API key once, stores only its hash and replaces the old one", async () => {
    const account = await merchant(10);
    const rotate = async () => (await (await post("/api/me/api-key", undefined, account.cookie)).json()).apiKey as string;
    const me = (key: string) => app.request("/api/me", { headers: { Authorization: `Bearer ${key}` } });
    const first = await rotate();
    expect(await (await me(first)).json()).toMatchObject({ id: account.id, hasApiKey: true, vault: account.vault });
    const second = await rotate();
    expect((await me(first)).status).toBe(401);
    expect((await me(second)).status).toBe(200);
    expect(JSON.stringify(database.prepare("SELECT * FROM merchants").all())).not.toContain(second);
    expect((await post("/api/me/api-key", undefined, { Authorization: "Bearer key" })).status).toBe(400);
  });

  it("limits sign-in and checkout attempts per client, trusting X-Forwarded-For only when told to", async () => {
    const attempt = (forwarded: string) => app.request("/api/auth/challenge?address=x", { headers: { "x-forwarded-for": forwarded } });
    for (let i = 0; i < 20; i++) expect((await attempt(`${i}`)).status).toBe(400);
    expect((await attempt("another")).status).toBe(429);
    app = createApi(store, { ...config, trustProxy: true }, vi.fn());
    for (let i = 0; i < 25; i++) expect((await attempt(`spoofed, ${i}`)).status).toBe(400);
    for (let i = 0; i < 10; i++) expect((await post("/api/public/products/prod_x/checkout")).status).toBe(404);
    expect((await post("/api/public/products/prod_x/checkout")).status).toBe(429);
    for (let i = 0; i < 275; i++) await attempt(`client ${i}`);
    expect((await attempt("one more")).status).toBe(429);
  });

  it("uses the public address behind a proxy that replaces Host", async () => {
    app = createApi(store, { ...config, trustProxy: true, publicUrl: "https://pay.example", clientIpHeader: "x-client" }, vi.fn());
    const address = Keypair.random().publicKey();
    const { message } = await (await app.request(`/api/auth/challenge?address=${address}`)).json();
    expect(message).toContain("Sign in to MuxPay at pay.example\n");
    const verify = (origin: string) => app.request("/api/auth/verify", {
      method: "POST", body: "{}", headers: { Origin: origin, Host: "internal.example" },
    });
    expect((await verify("https://pay.example")).status).toBe(400);
    expect((await verify("https://internal.example")).status).toBe(403);
    const attempt = (client: string) => app.request("/api/auth/challenge?address=x", { headers: { "x-client": client, "x-forwarded-for": "proxy" } });
    for (let i = 0; i < 25; i++) expect((await attempt(`${i}`)).status).toBe(400);
  });
});

describe("tenants", () => {
  it("keeps each merchant's invoices, products, balances, refunds and conversions apart", async () => {
    const [a, b] = [await merchant(10), await merchant(11)];
    const created = await post("/api/invoices", { amount: "100" }, a.cookie);
    expect(created.status).toBe(201);
    const invoice = await created.json();
    pay(invoice.id, a.vault);
    const product = await (await post("/api/products", { name: "Mug", priceUsd: "140000000" }, a.cookie)).json();
    const list = async (path: string, headers: Record<string, string>) => (await app.request(path, { headers })).json();

    expect(await list("/api/invoices", a.cookie)).toHaveLength(1);
    expect(await list("/api/invoices", b.cookie)).toEqual([]);
    expect(await list("/api/invoices", { Authorization: "Bearer key" })).toEqual([]);
    expect(await list("/api/products", a.cookie)).toEqual([product]);
    expect(await list("/api/products", b.cookie)).toEqual([]);

    for (const headers of [b.cookie, { Authorization: "Bearer key" }]) {
      expect((await post(`/api/invoices/${invoice.id}/refund`, {}, headers)).status).toBe(404);
      expect((await post(`/api/products/${product.id}/archive`, undefined, headers)).status).toBe(404);
    }
    expect(store.refunds.pending()).toEqual([]);
    expect(store.products.get(product.id)!.archived).toBe(false);

    await app.request("/api/balances", { headers: b.cookie });
    expect(treasury.balances).toHaveBeenLastCalledWith(b.vault);
    for (const path of ["/api/sweep", "/api/sweep/preview"]) {
      await post(path, { token: XLM }, b.cookie);
      expect(treasury.sweep.mock.lastCall![0]).toBe(b.vault);
    }

    // B's manual sweep of its whole balance must not cancel A's queued conversion.
    const usd = await (await post("/api/invoices", { currency: "USD", amountUsd: "100" }, a.cookie)).json();
    pay(usd.id, a.vault, 400n);
    store.conversions.skipBefore(b.id, XLM, Date.now() + 1000);
    expect(store.conversions.list(usd.id)).toMatchObject([{ status: "pending" }]);
    expect(store.conversions.next()).toMatchObject({ vault: a.vault });
    await post("/api/sweep", { token: XLM }, b.cookie);
    expect(store.conversions.list(usd.id)).toMatchObject([{ status: "pending" }]);

    for (const [method, path] of [["GET", "/api/me"], ["POST", "/api/me"], ["POST", "/api/me/api-key"],
      ["GET", "/api/invoices"], ["POST", "/api/invoices"], ["POST", `/api/invoices/${invoice.id}/refund`],
      ["GET", "/api/balances"], ["POST", "/api/sweep"], ["POST", "/api/sweep/preview"], ["GET", "/api/products"],
      ["POST", "/api/products"], ["POST", `/api/products/${product.id}/archive`]]) {
      expect([path, (await app.request(path, { method, headers: { Origin: origin } })).status]).toEqual([path, 401]);
    }
  });

  it("keeps the merchant's order reference and finds invoices by it", async () => {
    const [a, b] = [await merchant(10), await merchant(11)];
    const { id } = await (await post("/api/products", { name: "Mug", priceUsd: "140000000" }, a.cookie)).json();
    const checkout = (body?: object) => post(`/api/public/products/${id}/checkout`, body);
    const { invoiceId } = await (await checkout({ reference: "order-1042" })).json();
    await checkout();
    for (const reference of [7, "x".repeat(201)]) expect((await checkout({ reference })).status).toBe(400);
    const direct = await (await post("/api/invoices", { amount: "1", reference: "it's 5% & more" }, a.cookie)).json();
    expect(await (await app.request(`/api/invoices/${invoiceId}`)).json()).toMatchObject({ reference: "order-1042" });
    const find = async (reference: string, headers: Record<string, string>) =>
      (await (await app.request(`/api/invoices?reference=${encodeURIComponent(reference)}`, { headers })).json()).map((row: { id: string }) => row.id);
    expect(await find("order-1042", a.cookie)).toEqual([invoiceId]);
    expect(await find("it's 5% & more", a.cookie)).toEqual([direct.id]);
    expect(await find("order", a.cookie)).toEqual([]);
    expect(await find("order-1042", b.cookie)).toEqual([]);
  });

  it("only counts a payment that arrived in the invoice's own vault", async () => {
    const [a, b] = [await merchant(10), await merchant(11)];
    const invoice = await (await post("/api/invoices", { amount: "100" }, a.cookie)).json();
    for (const wrong of [b.vault, vault]) pay(invoice.id, wrong, 100n, XLM, wrong);
    expect(store.invoices.get(invoice.id)).toMatchObject({ status: "pending", paidAmount: "0" });
    pay(invoice.id, a.vault);
    expect(await (await app.request(`/api/invoices/${invoice.id}`)).json())
      .toMatchObject({ status: "paid", merchantName: "Shop 10", vault: a.vault });
  });

  it("sends only the built-in merchant's events to the server webhook", async () => {
    const a = await merchant(10);
    const invoice = await (await post("/api/invoices", { amount: "100" }, a.cookie)).json();
    pay(invoice.id, a.vault);
    expect(store.webhooks.due()).toEqual([]);
    const own = store.invoices.create("100", XLM, "", 3600).id;
    pay(own, vault);
    expect(store.webhooks.due().map(({ body }) => JSON.parse(body).invoiceId)).toEqual([own]);
  });

  it("refuses invoices until the vault is ready", async () => {
    const { cookie } = await signIn();
    for (const response of [await post("/api/invoices", { amount: "1" }, cookie),
      await post("/api/sweep", { token: XLM }, cookie), await app.request("/api/balances", { headers: cookie })]) {
      expect(response.status).toBe(409);
    }
  });

  it("sells an active product to anyone and hides an archived one", async () => {
    const a = await merchant(10, "Acme");
    const created = await post("/api/products", { name: "Mug", description: "Blue", priceUsd: "140000000" }, a.cookie);
    expect(created.status).toBe(201);
    const { id } = await created.json();
    expect(await (await app.request(`/api/public/products/${id}`)).json())
      .toEqual({ id, name: "Mug", description: "Blue", priceUsd: "140000000", merchantName: "Acme" });
    const before = Date.now();
    const checkout = await app.request(`/api/public/products/${id}/checkout`, { method: "POST" });
    expect(checkout.status).toBe(201);
    const { invoiceId } = await checkout.json();
    const detail = await (await app.request(`/api/invoices/${invoiceId}`)).json();
    expect(detail).toMatchObject({ currency: "USD", amountUsd: "140000000", description: "Mug", productId: id, vault: a.vault });
    expect(detail.expiresAt - before).toBeLessThanOrEqual(30 * 60_000 + 1000);
    expect((await post(`/api/products/${id}/archive`, undefined, a.cookie)).status).toBe(200);
    expect((await app.request(`/api/public/products/${id}`)).status).toBe(404);
    expect((await app.request(`/api/public/products/${id}/checkout`, { method: "POST" })).status).toBe(404);
  });
});

describe("refunds", () => {
  const prepare = () => {
    vi.spyOn(server, "getAccount").mockImplementation(async (address) => new Account(address, "1"));
    vi.spyOn(server, "prepareTransaction").mockImplementation(async (tx) => tx as Transaction);
  };
  async function paidInvoice(account: { cookie: Record<string, string>; vault: string }) {
    const invoice = await (await post("/api/invoices", { amount: "100" }, account.cookie)).json();
    pay(invoice.id, account.vault);
    return invoice.id as string;
  }
  const ledgerTime = (seconds: number) => vi.spyOn(server, "getTransaction")
    .mockResolvedValue({ status: "NOT_FOUND", oldestLedgerCloseTime: 1, latestLedgerCloseTime: seconds } as never);

  it("gives a merchant an unsigned transaction and expires it if the wallet never signs", async () => {
    prepare();
    const a = await merchant(10);
    const [first, second] = [await paidInvoice(a), await paidInvoice(a)];
    const response = await post(`/api/invoices/${first}/refund`, {}, a.cookie);
    expect(response.status).toBe(202);
    const refund = await response.json();
    const transaction = new Transaction(refund.unsignedXdr, Networks.TESTNET);
    expect(transaction.signatures).toEqual([]);
    expect(transaction.source).toBe(a.key.publicKey());
    expect(Buffer.from(transaction.hash()).toString("hex")).toBe(refund.txHash);
    expect(Number(transaction.timeBounds!.maxTime) - Date.now() / 1000).toBeGreaterThan(290);
    expect(store.refunds.pendingFor(a.vault)!.envelope).toBeNull();
    // Asking again returns the same transaction. The public invoice does not include it.
    expect(await (await post(`/api/invoices/${first}/refund`, {}, a.cookie)).json()).toEqual(refund);
    expect((await (await app.request(`/api/invoices/${first}`)).json()).refunds[0]).not.toHaveProperty("unsignedXdr");
    expect((await post(`/api/invoices/${second}/refund`, {}, a.cookie)).status).toBe(409);

    const send = vi.spyOn(server, "sendTransaction");
    const { processPending } = makeRefunds(server, store, config);
    const expires = Number(transaction.timeBounds!.maxTime);
    ledgerTime(expires);
    await processPending();
    expect(store.refunds.list(first)[0].status).toBe("pending");
    ledgerTime(expires + 1);
    await processPending();
    expect(store.refunds.list(first)[0].status).toBe("failed");
    expect(send).not.toHaveBeenCalled();
    expect((await post(`/api/invoices/${second}/refund`, {}, a.cookie)).status).toBe(202);
  });

  it("allows one pending refund per vault and records the one the owner submits", async () => {
    prepare();
    const [a, b] = [await merchant(10), await merchant(11)];
    const [first, second] = [await paidInvoice(a), await paidInvoice(b)];
    const own = store.invoices.create("100", XLM, "", 3600).id;
    pay(own, vault);
    expect((await post(`/api/invoices/${first}/refund`, {}, a.cookie)).status).toBe(202);
    expect((await post(`/api/invoices/${second}/refund`, {}, b.cookie)).status).toBe(202);
    const serverSigned = await (await post(`/api/invoices/${own}/refund`, {}, { Authorization: "Bearer key" })).json();
    expect(serverSigned).not.toHaveProperty("unsignedXdr");
    expect(new Transaction(store.refunds.pendingFor(vault)!.envelope!, Networks.TESTNET).source).toBe(operator.publicKey());
    expect(store.refunds.pending()).toHaveLength(3);

    vi.spyOn(server, "getTransaction").mockResolvedValue({ status: "SUCCESS" } as never);
    await makeRefunds(server, store, config).processPending();
    for (const id of [first, second, own]) expect(store.invoices.get(id)!.status).toBe("refunded");
    expect(store.refunds.pending()).toEqual([]);
  });

  describe("of dollar sales", () => {
    const swap = contract(20);
    const settlement = contract(4);
    const mixed = [...quotes, { token: USDC, label: "USDC", decimals: 7, amount: "100" }];
    let balance = 1000n;
    beforeEach(() => {
      balance = 1000n;
      prepare();
      vi.spyOn(server, "simulateTransaction").mockImplementation(async () => ({
        _parsed: true, transactionData: {}, result: { retval: nativeToScVal(balance, { type: "i128" }), auth: [] },
      } as never));
      const swapConfig = { ...config, refundSwap: swap };
      app = createApi(store, swapConfig, makeRefunds(server, store, swapConfig).queue, treasury);
    });
    const sale = (account: { id: string }) => store.invoices.create("100", XLM, "", 3600, mixed, account.id).id;
    const refund = (id: string, account: { cookie: Record<string, string> }, body = {}) =>
      post(`/api/invoices/${id}/refund`, body, account.cookie);
    const detail = async (id: string) => await (await app.request(`/api/invoices/${id}`)).json();
    function convert(id: string, amountOut: string) {
      store.conversions.sign(id, "sweep", 100);
      store.conversions.finish(id, amountOut, settlement);
    }
    /** The contract, function and arguments the owner is asked to sign. */
    function call(unsignedXdr: string) {
      const operation = new Transaction(unsignedXdr, Networks.TESTNET).operations[0];
      if (operation.type !== "invokeHostFunction") throw new Error("Not a contract call");
      const invocation = operation.func.type === "hostFunctionTypeInvokeContract" ? operation.func.invokeContract : undefined;
      return [scValToNative(xdr.ScVal.scvAddress(invocation!.contractAddress)), String(invocation!.functionName),
        ...[...invocation!.args].map(scValToNative)];
    }
    const settle = (returnValue?: xdr.ScVal) => {
      vi.spyOn(server, "getTransaction").mockResolvedValue({ status: "SUCCESS", returnValue } as never);
      return makeRefunds(server, store, config).processPending();
    };

    it("swaps a converted sale back into the token the customer paid with", async () => {
      const a = await merchant(10);
      const id = sale(a);
      pay(id, a.vault, 400n);
      store.conversions.sign(`${id}-400`, "sweep", 100);
      expect((await refund(id, a)).status).toBe(409);
      store.conversions.finish(`${id}-400`, "98", settlement);
      const result = await (await refund(id, a)).json();
      expect(result).toMatchObject({ to: payer, amount: "98", token: settlement, payoutToken: XLM });
      expect(call(result.unsignedXdr)).toEqual([swap, "refund", a.key.publicKey(), a.vault, settlement, 98n, XLM, payer, BigInt(id)]);
      // A merchant who closed the wallet can ask for the same transaction again.
      expect(await (await refund(id, a)).json()).toEqual(result);
      expect((await detail(id)).paymentRefunds).toMatchObject([{ unavailable: "processing" }]);
      await settle(nativeToScVal(395n, { type: "i128" }));
      expect(await detail(id)).toMatchObject({
        status: "refunded", paidAmount: "100", refundedAmount: "100", paymentRefunds: [{ unavailable: "refunded" }],
        refunds: [{ status: "succeeded", amount: "98", payoutToken: XLM, payoutAmount: "395" }],
      });
      expect((await refund(id, a)).status).toBe(400);
    });

    it("sends an unconverted payment back as it came and never converts it as well", async () => {
      const a = await merchant(10);
      const id = sale(a);
      pay(id, a.vault, 400n);
      const result = await (await refund(id, a)).json();
      expect(call(result.unsignedXdr)).toEqual([a.vault, "refund", a.key.publicKey(), XLM, payer, 400n, BigInt(id)]);
      expect(store.conversions.next()).toBeUndefined();
      expect(() => store.conversions.sign(`${id}-400`, "sweep", 100)).toThrow("being refunded");
      await settle();
      expect(store.conversions.next()).toBeUndefined();
      expect(await detail(id)).toMatchObject({ status: "refunded", conversions: [{ status: "skipped", reason: "Refunded" }] });
    });

    it("reports a late payment, keeps it out of conversion and lets the merchant return it", async () => {
      const a = await merchant(10);
      const id = sale(a);
      const listed = async () => (await (await app.request("/api/invoices", { headers: a.cookie })).json())[0];
      expect(await listed()).not.toHaveProperty("latePayment");
      database.prepare("UPDATE invoices SET expires_at = ?").run(Date.now() - 1);
      pay(id, a.vault, 400n);
      expect(await detail(id)).toMatchObject({
        status: "expired", paidAmount: "0", latePayment: "received", payments: [{ amount: "400", late: true }],
      });
      expect(await listed()).toMatchObject({ latePayment: "received" });
      expect(store.conversions.next()).toBeUndefined();
      const result = await (await refund(id, a)).json();
      expect(call(result.unsignedXdr)).toEqual([a.vault, "refund", a.key.publicKey(), XLM, payer, 400n, BigInt(id)]);
      await settle();
      expect(await detail(id)).toMatchObject({ status: "expired", latePayment: "refunded" });
    });

    it("converts the payment after all when the refund is never signed", async () => {
      const a = await merchant(10);
      const id = sale(a);
      pay(id, a.vault, 400n);
      await refund(id, a);
      ledgerTime(Date.now() / 1000 + 400);
      await makeRefunds(server, store, config).processPending();
      expect(store.conversions.next()?.eventId).toBe(`${id}-400`);
    });

    it("refunds mixed payments one at a time and counts each in dollars", async () => {
      const a = await merchant(10);
      const id = sale(a);
      pay(id, a.vault, 200n);
      pay(id, a.vault, 50n, USDC);
      convert(`${id}-200`, "49");
      expect((await refund(id, a)).status).toBe(400);
      expect((await refund(id, a, { eventId: `${id}-50`, amount: "1" })).status).toBe(400);
      expect((await refund(id, a, { eventId: "other" })).status).toBe(404);
      expect((await refund(id, a, { eventId: `${id}-50` })).status).toBe(202);
      await settle();
      expect(await detail(id)).toMatchObject({ status: "paid", refundedAmount: "50" });
      expect((await refund(id, a)).status).toBe(202);
      await settle(nativeToScVal(199n, { type: "i128" }));
      expect(await detail(id)).toMatchObject({ status: "refunded", refundedAmount: "100" });
    });

    it("refuses when the money is not in the vault or its proceeds are unknown", async () => {
      const a = await merchant(10);
      const [withdrawn, byHand] = [sale(a), sale(a)];
      pay(withdrawn, a.vault, 400n);
      balance = 399n;
      const response = await refund(withdrawn, a);
      expect(response.status).toBe(409);
      expect((await response.json()).error).toContain("no longer holds enough");
      pay(byHand, a.vault, 400n);
      store.conversions.skip(`${byHand}-400`, "ConvertedManually");
      expect((await refund(byHand, a)).status).toBe(409);
      expect(store.refunds.pending()).toEqual([]);
    });
  });
});

describe("vault creation", () => {
  const simulation = (owner?: string) => vi.spyOn(server, "simulateTransaction").mockResolvedValue((owner
    ? { result: { retval: nativeToScVal(owner, { type: "address" }), auth: [] }, transactionData: {}, latestLedger: 1 }
    : { error: "HostError: Error(Storage, MissingValue)", latestLedger: 1 }) as never);

  function network() {
    vi.spyOn(server, "getAccount").mockImplementation(async (address) => new Account(address, "1"));
    vi.spyOn(server, "getLatestLedger").mockResolvedValue({ sequence: 500 } as never);
    vi.spyOn(server, "prepareTransaction").mockImplementation(async (tx) => tx as Transaction);
    return vi.spyOn(server, "sendTransaction").mockResolvedValue({ status: "PENDING", hash: "hash" } as never);
  }

  it("derives the same address as the Stellar CLI", () => {
    expect(contractAddress("GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7", Buffer.alloc(32, 1)))
      .toBe("CDKDZKEHVUI6LBZV2JYCUEZONABYJM2VNQD54UT57577NOLXPSKL6QYN");
  });

  it("deploys once, and picks up where it stopped after a restart", async () => {
    const account = await signIn();
    expect(await (await post("/api/me", { name: "Acme" }, account.cookie)).json()).toMatchObject({ vaultStatus: "creating" });
    const { salt } = store.vaults.next()!;
    const send = network();
    const simulate = simulation();
    vi.spyOn(server, "pollTransaction").mockRejectedValue(new Error("lost connection"));
    const work = () => makeVaultWorker(server, store, config, relayer, makeLock())();
    await expect(work()).rejects.toThrow("lost connection");
    expect(send).toHaveBeenCalledTimes(1);

    // Still within its time bounds: wait rather than send a second deployment.
    const { deployExpires } = store.vaults.next()!;
    const status = vi.spyOn(server, "getTransaction")
      .mockResolvedValue({ status: "NOT_FOUND", latestLedgerCloseTime: deployExpires } as never);
    await work();
    expect(send).toHaveBeenCalledTimes(1);

    simulate.mockRestore();
    simulation(account.key.publicKey());
    await work();
    const address = contractAddress(relayer.publicKey(), Buffer.from(salt, "hex"));
    expect(store.merchants.get(account.id)).toMatchObject({ vaultStatus: "ready", vault: address });
    expect(store.cursors.get(0)).toEqual({ ledger: 500, token: null });
    expect(send).toHaveBeenCalledTimes(1);
    status.mockRestore();
  });

  it("gives up after repeated failures and keeps the same salt on retry", async () => {
    const account = await signIn();
    await post("/api/me", { name: "Acme" }, account.cookie);
    const { salt } = store.vaults.next()!;
    network();
    simulation();
    vi.spyOn(server, "pollTransaction").mockResolvedValue({ status: "FAILED" } as never);
    vi.spyOn(server, "getTransaction").mockResolvedValue({ status: "FAILED" } as never);
    const work = makeVaultWorker(server, store, config, relayer, makeLock());
    for (let i = 0; i < 5; i++) await expect(work()).rejects.toThrow("FAILED");
    await work();
    expect(store.merchants.get(account.id)!.vaultStatus).toBe("failed");
    expect(store.vaults.next()).toBeUndefined();
    await post("/api/me", { name: "Acme" }, account.cookie);
    expect(store.vaults.next()).toMatchObject({ salt, attempts: 0 });
  });

  it("limits new vaults per hour and reports when creation is not configured", async () => {
    app = createApi(store, { ...config, trustProxy: true }, vi.fn());
    const from = (address: string, headers: Record<string, string>, name = "Shop") =>
      post("/api/me", { name }, { ...headers, "X-Forwarded-For": address });
    for (let i = 0; i < 5; i++) expect((await from("1.1.1.1", (await signIn()).cookie)).status).toBe(200);
    const account = await signIn();
    expect((await from("1.1.1.1", account.cookie, "Late")).status).toBe(429);
    expect(store.merchants.get(account.id)).toMatchObject({ vaultStatus: "none", name: "" });
    // One visitor cannot use up everyone else's turn, but there is a limit for all of them together.
    expect((await from("2.2.2.2", account.cookie)).status).toBe(200);
    database.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 94)
      INSERT INTO merchants (id, requested_at, created_at) SELECT 'm' || i, ?, 0 FROM n`).run(Date.now());
    const last = await signIn();
    expect((await from("3.3.3.3", last.cookie)).status).toBe(429);
    app = createApi(store, { ...config, vaultDeploy: undefined }, vi.fn());
    expect((await post("/api/me", { name: "Late" }, last.cookie)).status).toBe(503);
  });

  it("runs locked jobs one at a time, even after one fails", async () => {
    const lock = makeLock();
    const order: string[] = [];
    let release!: () => void;
    const first = lock(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      order.push("first");
      throw new Error("failed");
    });
    const second = lock(async () => { order.push("second"); });
    await Promise.resolve();
    release();
    await expect(first).rejects.toThrow("failed");
    await second;
    expect(order).toEqual(["first", "second"]);
  });
});

describe("event watcher", () => {
  const cursorAt = (ledger: bigint) => `${ledger << 32n}-0`;
  const events = (cursor: string) => vi.spyOn(server, "getEvents")
    .mockResolvedValue({ events: [], latestLedger: 1000, cursor } as never);
  const health = () => vi.spyOn(server, "getHealth").mockResolvedValue({ latestLedger: 1000, oldestLedger: 1 } as never);
  const topics = (request: unknown) => (request as rpc.Api.GetEventsRequest).filters[0].topics!
    .map(([, , to]) => xdr.ScVal.fromXDR(to, "base64"));

  it("watches five vaults per batch and rewinds a batch for a new vault", async () => {
    health();
    const getEvents = events(cursorAt(900n));
    const watch = makeWatcher(server, store, config);
    await watch();
    expect(store.cursors.get(0)).toEqual({ ledger: 1000, token: cursorAt(900n) });

    for (let i = 0; i < 5; i++) await merchant(20 + i);
    expect(store.cursors.batches().map(({ vaults }) => vaults.length)).toEqual([5, 1]);
    // These vaults joined at ledger 100, before the batch's position.
    expect(store.cursors.get(0)).toEqual({ ledger: 100, token: null });
    expect(store.cursors.get(1)).toEqual({ ledger: 100, token: null });
    getEvents.mockClear();
    await watch();
    expect(getEvents.mock.calls.map(([request]) => (request as { startLedger: number }).startLedger)).toEqual([100, 100]);
    expect(getEvents.mock.calls.map(([request]) => topics(request).length)).toEqual([5, 1]);
  });

  it("keeps a batch that is behind the new vault where it is", async () => {
    store.cursors.save({ ledger: 1000, token: cursorAt(50n) });
    await merchant(20);
    expect(store.cursors.get(0)).toEqual({ ledger: 1000, token: cursorAt(50n) });
  });

  it("does not move the cursor past a vault that joined during the request", async () => {
    store.cursors.save({ ledger: 90, token: cursorAt(90n) });
    const account = await signIn();
    await post("/api/me", { name: "Acme" }, account.cookie);
    vi.spyOn(server, "getEvents").mockImplementation(async () => {
      store.vaults.ready(account.id, contract(20), 100);
      return { events: [], latestLedger: 1000, cursor: cursorAt(1000n) } as never;
    });
    await makeWatcher(server, store, config)();
    expect(store.cursors.get(0)).toEqual({ ledger: 90, token: cursorAt(90n) });
  });

  // The RPC rejects with a plain object, not an Error.
  const outOfRange = { code: -32600, message: "startLedger must be within the ledger range: 500 - 1000" };

  it("restarts from the oldest ledger when the saved cursor is older than the RPC history", async () => {
    vi.spyOn(server, "getHealth").mockResolvedValue({ latestLedger: 1000, oldestLedger: 500 } as never);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    store.cursors.save({ ledger: 90, token: cursorAt(90n) });
    const getEvents = vi.spyOn(server, "getEvents").mockRejectedValueOnce(outOfRange)
      .mockResolvedValue({ events: [], latestLedger: 1000, cursor: cursorAt(1000n) } as never);
    await makeWatcher(server, store, config)();
    expect(getEvents.mock.calls[1][0]).toMatchObject({ startLedger: 500 });
    expect(store.cursors.get(0)).toEqual({ ledger: 1000, token: cursorAt(1000n) });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Ledgers 90 to 499 were not read"));
    warn.mockRestore();
  });

  it("keeps the cursor on other errors, and on a range error that is not about old history", async () => {
    vi.spyOn(server, "getHealth").mockResolvedValue({ latestLedger: 1000, oldestLedger: 500 } as never);
    for (const [ledger, error] of [[90n, { code: -32603, message: "database is busy" }], [2000n, outOfRange]] as const) {
      store.cursors.save({ ledger: Number(ledger), token: cursorAt(ledger) });
      vi.spyOn(server, "getEvents").mockReset().mockRejectedValue(error);
      await expect(makeWatcher(server, store, config)()).rejects.toBe(error);
      expect(store.cursors.get(0)).toEqual({ ledger: Number(ledger), token: cursorAt(ledger) });
    }
  });
});

it("upgrades a single-merchant database without losing its cursor or data", () => {
  const old = new DatabaseSync(":memory:");
  old.exec(`
    CREATE TABLE invoices (id INTEGER PRIMARY KEY, amount TEXT NOT NULL, token TEXT NOT NULL, description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', paid_amount TEXT NOT NULL DEFAULT '0', refunded_amount TEXT NOT NULL DEFAULT '0',
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, metadata TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE refunds (tx_hash TEXT PRIMARY KEY, invoice_id INTEGER NOT NULL, recipient TEXT NOT NULL, amount TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', envelope TEXT, expires_at INTEGER NOT NULL);
    CREATE UNIQUE INDEX one_pending_refund ON refunds(status) WHERE status = 'pending';
    CREATE TABLE cursor (id INTEGER PRIMARY KEY CHECK (id = 1), vault TEXT NOT NULL, ledger INTEGER, token TEXT);
    INSERT INTO cursor VALUES (1, '${vault}', 77, 'saved');
    INSERT INTO invoices (id, amount, token, description, created_at, expires_at) VALUES (5, '1', 'T', '', 1, 2);
    INSERT INTO refunds VALUES ('r', 5, 'G', '1', 'pending', 'xdr', 3);
  `);
  for (let start = 0; start < 2; start++) new Store(old, vault);
  const upgraded = new Store(old, vault);
  expect(upgraded.cursors.get()).toEqual({ ledger: 77, token: "saved" });
  expect(upgraded.invoices.list("default")).toHaveLength(1);
  expect(upgraded.refunds.pendingFor(vault)).toMatchObject({ txHash: "r", envelope: "xdr" });
  expect(() => new Store(old, USDC)).toThrow("different vault");
  old.close();
});

it("serves the app pages and lets only the embedded checkout be framed", async () => {
  const dist = mkdtempSync(join(tmpdir(), "muxpay-"));
  writeFileSync(join(dist, "index.html"), "<div id=root></div>");
  writeFileSync(join(dist, "embed.js"), "window.MuxPay = {}");
  servePages(app, dist);
  for (const path of ["/", "/dashboard", "/dashboard/products", "/pay/1", "/embed/prod_a", "/api/health"]) {
    const response = await app.request(path);
    expect([path, response.status]).toEqual([path, 200]);
    expect([path, response.headers.get("content-security-policy")])
      .toEqual([path, path.startsWith("/embed/") ? null : "frame-ancestors 'none'"]);
  }
  const script = await app.request("/embed.js");
  expect(await script.text()).toBe("window.MuxPay = {}");
  expect(script.headers.get("content-type")).toContain("javascript");
  rmSync(dist, { recursive: true });
});
