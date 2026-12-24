import { DatabaseSync } from "node:sqlite";
import { StrKey } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyWebhook } from "@muxpay/sdk";
import { TESTNET_RPC, USDC, XLM } from "@muxpay/sdk/stellar";
import { createApi } from "./api";
import { hashed } from "./auth";
import type { Config } from "./config";
import { DEFAULT_MERCHANT, Store } from "./db";
import { deliverWebhooks } from "./watcher";
import type { Send } from "./watcher";
import { publicLookup } from "./webhook-send";
import { checkWebhookUrl, isPublicAddress } from "./webhook-target";

const dns = vi.hoisted(() => ({ hosts: {} as Record<string, string[]> }));
vi.mock("node:dns/promises", () => ({
  resolve4: async (host: string) => dns.hosts[host]?.filter((address) => !address.includes(":")) ?? [],
  resolve6: async (host: string) => dns.hosts[host]?.filter((address) => address.includes(":")) ?? [],
}));
vi.mock("node:dns", () => ({
  lookup: (host: string, _options: unknown, callback: (error: null, found: object[]) => void) =>
    callback(null, (dns.hosts[host] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))),
}));

const vault = StrKey.encodeContract(Buffer.alloc(32, 1));
const config: Config = {
  vault, dbPath: ":memory:", port: 8787, rpcUrl: TESTNET_RPC, acceptedTokens: [XLM, USDC], apiKey: "key",
};

let store: Store;
let app: ReturnType<typeof createApi>;

beforeEach(() => {
  dns.hosts = { "a.example": ["93.184.215.14"], "b.example": ["2606:4700::6810:84e5"] };
  store = new Store(new DatabaseSync(":memory:"), vault);
  app = createApi(store, config, async () => { throw new Error("unused"); });
});
afterEach(() => vi.unstubAllGlobals());

/** A signed-up merchant and their API key. */
function merchant(name: string) {
  const { id } = store.sessions.signIn(`G${name}`);
  store.merchants.setApiKey(id, hashed(`mux_${name}`));
  return { id, key: `mux_${name}` };
}

const call = (key: string, method: string, path = "", body?: object) => app.request(`/api/me/webhook${path}`, {
  method, headers: { Authorization: `Bearer ${key}` }, ...(body && { body: JSON.stringify(body) }),
});

async function setUp(name: string) {
  const account = merchant(name);
  const response = await call(account.key, "POST", "", { url: `https://${name}.example/hook` });
  const { secret } = await response.json() as { secret: string };
  return { ...account, secret };
}

function paid(merchantId: string) {
  const { id } = store.invoices.create("100", XLM, "test", 60, undefined, merchantId);
  store.webhooks.enqueue({ type: "invoice.paid", status: "paid", invoiceId: id, amount: "100", token: XLM, txHash: "ab" });
  return id;
}

describe("webhook targets", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
    "255.255.255.255", "::1", "::", "fe80::1", "fd00::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1",
    "64:ff9b::7f00:1", "2002:7f00:1::", "2001:db8::1", "2001::1",
  ])("treats %s as not public", (address) => expect(isPublicAddress(address)).toBe(false));

  it.each(["93.184.215.14", "172.32.0.1", "2606:4700::6810:84e5", "2001:4860:4860::8888"])(
    "treats %s as public", (address) => expect(isPublicAddress(address)).toBe(true));

  it.each([
    "http://a.example/", "https://user:pass@a.example/", "https://localhost/", "https://app.localhost/",
    "https://printer.local/", "https://intranet/", "https://127.1/", "https://0x7f000001/", "https://2130706433/",
    "https://[::1]/", "https://[::ffff:10.0.0.1]/", "https://unknown.example/", "not a url",
  ])("refuses %s", async (url) => await expect(checkWebhookUrl(url)).rejects.toThrow());

  it("refuses a host with any private address", async () => {
    dns.hosts["mixed.example"] = ["93.184.215.14", "10.0.0.1"];
    await expect(checkWebhookUrl("https://mixed.example/")).rejects.toThrow("private");
    const error = await new Promise((resolve) => publicLookup("mixed.example", { all: true }, resolve));
    expect(String(error)).toContain("private or local");
  });
});

describe("merchant webhooks", () => {
  it("issues a secret once, rotates it and removes it, only for the caller", async () => {
    const a = await setUp("a");
    const b = merchant("b");
    expect(a.secret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(await (await call(a.key, "GET")).json()).toEqual({ url: "https://a.example/hook" });
    expect(await (await call(a.key, "POST", "", { url: "https://a.example/new" })).json())
      .toEqual({ url: "https://a.example/new" });
    expect(await (await call(b.key, "GET")).json()).toEqual({ url: null });
    expect((await call(b.key, "POST", "/secret")).status).toBe(404);
    expect((await call(b.key, "DELETE")).status).toBe(204);
    const rotated = await (await call(a.key, "POST", "/secret")).json() as { secret: string };
    expect(rotated.secret).not.toBe(a.secret);
    expect(store.webhooks.target(a.id)).toEqual({ url: "https://a.example/new", secret: rotated.secret });
    expect((await call(a.key, "DELETE")).status).toBe(204);
    expect(store.webhooks.target(a.id)).toBeUndefined();
  });

  it("requires sign-in, a same-origin page for cookies, a public address, and leaves the default account alone", async () => {
    const a = merchant("a");
    expect((await app.request("/api/me/webhook")).status).toBe(401);
    expect((await call("mux_wrong", "GET")).status).toBe(401);
    store.sessions.create(hashed("session"), a.id, Date.now() + 60_000);
    const crossSite = await app.request("/api/me/webhook", {
      method: "DELETE", headers: { Cookie: "muxpay_session=session", Origin: "https://evil.example" },
    });
    expect(crossSite.status).toBe(403);
    expect((await call(a.key, "POST", "", { url: "https://127.0.0.1/" })).status).toBe(400);
    expect((await call("key", "POST", "", { url: "https://a.example/" })).status).toBe(400);
  });

  it("sends each merchant only their own events, signed with their own secret", async () => {
    const [a, b] = [await setUp("a"), await setUp("b")];
    const none = merchant("c");
    const [first, second] = [paid(a.id), paid(b.id)];
    paid(none.id);
    paid(DEFAULT_MERCHANT);
    const sent: { url: string; body: string; signature: string }[] = [];
    const send: Send = async (url, body, headers) => { sent.push({ url, body, signature: headers["MuxPay-Signature"] }); };

    await deliverWebhooks(store, undefined, send);

    expect(sent.map(({ url, body }) => [url, JSON.parse(body).invoiceId]).sort()).toEqual([
      ["https://a.example/hook", first], ["https://b.example/hook", second],
    ]);
    for (const { url, body, signature } of sent) {
      const [own, other] = url.includes("a.example") ? [a, b] : [b, a];
      expect(verifyWebhook(own.secret, body, signature)).toBe(true);
      expect(verifyWebhook(other.secret, body, signature)).toBe(false);
    }
    expect(store.webhooks.due()).toEqual([]);
  });

  it("does not let a hanging receiver hold back another merchant's event", async () => {
    const [a, b] = [await setUp("a"), await setUp("b")];
    for (let i = 0; i < 30; i++) paid(a.id);
    paid(b.id);
    const reached: string[] = [];
    let release = () => {};
    const hang = new Promise<void>((resolve) => { release = resolve; });
    const work = deliverWebhooks(store, undefined, async (url) => {
      reached.push(url);
      if (url.includes("a.example")) await hang;
    });
    await vi.waitFor(() => expect(reached).toContain("https://b.example/hook"));
    release();
    await work;
  });

  it("checks the address again at delivery, and drops waiting events when the webhook is removed", async () => {
    const a = await setUp("a");
    paid(a.id);
    dns.hosts["a.example"] = ["192.168.0.10"];
    const send = vi.fn<Send>(async () => {});
    await deliverWebhooks(store, undefined, send);
    expect(send).not.toHaveBeenCalled();
    expect(store.db.prepare("SELECT last_error FROM webhook_deliveries").get()?.last_error).toContain("private");
    await call(a.key, "DELETE");
    expect(store.db.prepare("SELECT count(*) AS count FROM webhook_deliveries").get()?.count).toBe(0);
  });

  it("gives deliveries queued by an earlier version to the default merchant", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE webhook_deliveries (
      id TEXT PRIMARY KEY, body TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL, delivered_at INTEGER, failed_at INTEGER, last_error TEXT)`);
    db.prepare("INSERT INTO webhook_deliveries (id, body, next_attempt_at) VALUES ('old', '{}', 0)").run();
    const upgraded = new Store(db, vault, true);
    const fetch = vi.fn(async () => new Response(null));
    vi.stubGlobal("fetch", fetch);
    await deliverWebhooks(upgraded, { url: "http://127.0.0.1:8788/webhooks", secret: "s" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(upgraded.webhooks.due()).toEqual([]);
  });
});
