import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Address, nativeToScVal } from "@stellar/stellar-sdk";
import { decodeTransferEvent, invoiceAddress, verifyWebhook } from "@muxpay/sdk";
import type { GuardStatus, Health, Invoice, InvoiceDetail, Refund, SweepResult, TreasuryBalances, WebhookEvent } from "@muxpay/sdk/types";
import { XLM } from "@muxpay/sdk/stellar";
import { loadEnv } from "./env";
import { pay, testnet } from "./testnet";

export async function startWebhookReceiver(secret: string, port = 0, path = "/webhooks") {
  const events: WebhookEvent[] = [];
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== path) {
        response.writeHead(404).end();
        return;
      }
      request.setEncoding("utf8");
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 65_536) {
          response.writeHead(413).end();
          return;
        }
      }
      const signature = request.headers["muxpay-signature"];
      assert(typeof signature === "string" && verifyWebhook(secret, body, signature));
      events.push(JSON.parse(body) as WebhookEvent);
      response.writeHead(204).end();
    } catch {
      response.writeHead(400).end("Invalid webhook");
    }
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  return { url: `http://127.0.0.1:${address.port}${path}`, events, close: () => server.close() };
}

export async function waitFor<T>(label: string, check: () => Promise<T | undefined>, timeout = 90_000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const result = await check();
    if (result !== undefined) return result;
    await pause(1000);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export async function runE2E(baseUrl: string, events: WebhookEvent[], apiKey = process.env.API_KEY) {
  async function request<T>(path: string, body?: object): Promise<T> {
    const response = await fetch(new URL(path, baseUrl), {
      method: body ? "POST" : "GET",
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`${path} HTTP ${response.status}: ${await response.text()}`);
    return response.json() as Promise<T>;
  }

  const health = await request<Health>("/api/health");
  const amount = "10000000";
  const invoice = await request<Invoice>("/api/invoices", { amount, token: XLM, description: "Testnet demo" });
  assert.equal(invoice.address, invoiceAddress(health.vault, BigInt(invoice.id)));
  assert.equal(invoice.status, "pending");
  const rpc = testnet();
  const payment = await pay(rpc, invoice.address, BigInt(amount));
  console.log(`Paid W address ${invoice.address} in ${payment.txHash}`);
  const invoicePath = `/api/invoices/${invoice.id}`;
  const paid = await waitFor("paid invoice", async () => {
    const detail = await request<InvoiceDetail>(invoicePath);
    return detail.status === "paid" ? detail : undefined;
  });
  assert.equal(paid.paidAmount, amount);
  assert.equal(paid.payments.length, 1);
  assert.equal(paid.payments[0].txHash, payment.txHash);
  assert.equal(paid.payments[0].from, payment.payer);
  const paidEvent = await waitFor("signed invoice.paid webhook", async () =>
    events.find((event) => event.type === "invoice.paid" && event.invoiceId === invoice.id));
  assert.equal(paidEvent.txHash, payment.txHash);
  assert.equal(paidEvent.amount, amount);
  console.log(`Verified signed invoice.paid webhook ${paidEvent.id}`);

  const refund = await request<Refund>(`${invoicePath}/refund`, {});
  assert.equal(refund.to, payment.payer);
  const refunded = await waitFor("refund settlement", async () => {
    const detail = await request<InvoiceDetail>(invoicePath);
    assert(!detail.refunds.some((item) => item.txHash === refund.txHash && item.status === "failed"),
      `Refund failed: ${refund.txHash}`);
    return detail.status === "refunded" ? detail : undefined;
  });
  assert.equal(refunded.refundedAmount, amount);
  assert(refunded.refunds.some((item) => item.txHash === refund.txHash && item.status === "succeeded"));
  const refundTx = await rpc.getTransaction(refund.txHash);
  assert(refundTx.status === "SUCCESS");
  const refundTransfers = await rpc.getEvents({
    startLedger: refundTx.ledger, endLedger: refundTx.ledger + 1,
    filters: [{ type: "contract", contractIds: [XLM], topics: [[
      nativeToScVal("transfer", { type: "symbol" }).toXDR("base64"),
      new Address(health.vault).toScVal().toXDR("base64"),
      new Address(payment.payer).toScVal().toXDR("base64"),
      "*",
    ]] }],
  });
  assert(refundTransfers.events.some((event) =>
    event.txHash === refund.txHash && decodeTransferEvent(event)?.amount === BigInt(amount)));

  const refundEvent = await waitFor("signed invoice.refunded webhook", async () =>
    events.find((event) => event.type === "invoice.refunded" && event.invoiceId === invoice.id));
  assert.equal(refundEvent.txHash, refund.txHash);
  assert(health.treasuryEnabled && health.settlement, "Run setup to configure the Layer 1 treasury");
  const guard = await request<GuardStatus>("/api/guard/XLM");
  assert(guard.price && guard.price.sources >= 2);
  assert(guard.readings.filter(({ used }) => used).length >= 2);
  const usd = await request<Invoice>("/api/invoices", {
    currency: "USD", amountUsd: "5000000", description: "Testnet USD demo",
  });
  assert.equal(usd.address, invoiceAddress(health.vault, BigInt(usd.id)));
  assert.equal(usd.amountUsd, "5000000");
  assert(usd.quotes?.some(({ token }) => token === health.settlement));
  const xlmQuote = usd.quotes?.find(({ token }) => token === XLM);
  assert(xlmQuote);
  const balanceOf = async (token: string) => {
    const { balances } = await request<TreasuryBalances>("/api/balances");
    const balance = balances.find((row) => row.token === token);
    assert(balance);
    return BigInt(balance.amount);
  };
  // The agent demo's payment converts in the background. Let it finish so balances stay comparable.
  await waitFor("earlier conversions", async () => {
    const details = await Promise.all((await request<Invoice[]>("/api/invoices"))
      .map(({ id }) => request<InvoiceDetail>(`/api/invoices/${id}`)));
    return details.every(({ conversions }) => conversions.every(({ status }) => status !== "pending")) || undefined;
  });
  assert(health.autoConvert);
  const before = await balanceOf(health.settlement);
  const beforeXlm = await balanceOf(XLM);
  const usdPayment = await pay(rpc, usd.address, BigInt(xlmQuote.amount));
  const usdPaid = await waitFor("paid USD invoice", async () => {
    const detail = await request<InvoiceDetail>(`/api/invoices/${usd.id}`);
    return detail.status === "paid" ? detail : undefined;
  });
  assert.equal(usdPaid.paidAmount, usd.amountUsd);
  assert.deepEqual(usdPaid.quotes, usd.quotes);
  const usdWebhook = await waitFor("signed USD invoice.paid webhook", async () =>
    events.find((event) => event.type === "invoice.paid" && event.invoiceId === usd.id));
  assert.equal(usdWebhook.txHash, usdPayment.txHash);
  assert.equal(usdWebhook.amount, xlmQuote.amount);

  const blocked = await request<SweepResult>("/api/sweep", { token: XLM, amount: xlmQuote.amount, route: "soroswap-usdc" });
  assert.equal(blocked.reason, "PoolPriceDeviates");
  assert(blocked.decision && !blocked.decision.ok);
  assert.equal(blocked.txHash, undefined);
  const swept = await waitFor("automatic conversion", async () => {
    const [conversion] = (await request<InvoiceDetail>(`/api/invoices/${usd.id}`)).conversions;
    assert(conversion?.reason === undefined, `Conversion refused: ${conversion?.reason}`);
    return conversion.status === "succeeded" ? conversion : undefined;
  });
  assert(swept.txHash && swept.paymentTxHash === usdPayment.txHash && swept.amount === xlmQuote.amount);
  const sweepTx = await rpc.getTransaction(swept.txHash);
  assert(sweepTx.status === "SUCCESS");
  assert.equal(sweepTx.returnValue?.type, "scvI128");
  const netOut = (await balanceOf(health.settlement)) - before;
  assert(netOut >= BigInt(blocked.decision.minOut) * 99n / 100n, "Conversion was below the fair price");
  assert.equal(swept.amountOut, netOut.toString());
  // The payment arrived and was sold, so the XLM balance ends where it started.
  assert.equal(await balanceOf(XLM), beforeXlm);
  assert.equal((sweepTx.returnValue.i128.hi << 64n) + sweepTx.returnValue.i128.lo, netOut);
  console.log(JSON.stringify({
    vault: health.vault, invoiceId: invoice.id, address: invoice.address,
    payer: payment.payer, paymentTx: payment.txHash, refundTx: refund.txHash,
    usdInvoiceId: usd.id, usdPaymentTx: usdPayment.txHash,
    sweepAmountIn: xlmQuote.amount, sweepTx: swept.txHash, sweepAmountOut: netOut.toString(),
    circlePool: blocked.decision, circleRejection: blocked.reason,
  }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadEnv();
  if (!process.env.WEBHOOK_URL || !process.env.WEBHOOK_SECRET) {
    throw new Error("Set WEBHOOK_URL to a loopback HTTP URL and set WEBHOOK_SECRET on both the server and e2e");
  }
  const url = new URL(process.env.WEBHOOK_URL);
  assert(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname));
  const receiver = await startWebhookReceiver(process.env.WEBHOOK_SECRET, Number(url.port || 80), url.pathname + url.search);
  try {
    await runE2E(process.env.BASE_URL || `http://127.0.0.1:${process.env.PORT || 8787}`, receiver.events);
  } finally {
    receiver.close();
  }
}
