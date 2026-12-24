import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Contract, Keypair, nativeToScVal, Networks, scValToNative, Transaction } from "@stellar/stellar-sdk";
import { scAddress, scAmount, scSymbol, simulate, submit, trustlineFor, XLM } from "@muxpay/sdk/stellar";
import type { AuthChallenge, Invoice, InvoiceDetail, Merchant, Product, Refund, TreasuryBalances } from "@muxpay/sdk/types";
import { waitFor } from "./e2e";
import { repriceDemoPool } from "./pool";
import { fund, pay, signedOperation, testnet } from "./testnet";

/** A new merchant signs in, gets a vault, sells a product twice, refunds one sale and withdraws the other. MuxPay's own key then tries to take the money. */
export async function runMerchantDemo(baseUrl: string) {
  const server = testnet();
  const operator = Keypair.fromSecret(process.env.OPERATOR_SECRET!);
  await repriceDemoPool(server, operator, {
    pair: process.env.DEMO_PAIR_ID!, settlement: process.env.SETTLEMENT_TOKEN!, guard: process.env.PRICE_GUARD_ID!,
  });
  const merchant = Keypair.random();
  await fund(server, merchant);
  let cookie = "";
  const call = async (path: string, body?: object, headers: Record<string, string> = { Cookie: cookie, Origin: baseUrl }) =>
    fetch(new URL(path, baseUrl), { method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers });
  const request = async <T>(path: string, body?: object): Promise<T> => {
    const response = await call(path, body);
    if (!response.ok) throw new Error(`${path} HTTP ${response.status}: ${await response.text()}`);
    return response.json() as Promise<T>;
  };

  const { nonce, message } = await request<AuthChallenge>(`/api/auth/challenge?address=${merchant.publicKey()}`);
  const digest = createHash("sha256").update(`Stellar Signed Message:\n${message}`).digest();
  const signature = Buffer.from(merchant.sign(digest)).toString("base64");
  const signIn = await call("/api/auth/verify", { nonce, signature });
  assert.equal(signIn.status, 200);
  cookie = signIn.headers.get("set-cookie")!.split(";")[0];
  assert.equal((await call("/api/auth/verify", { nonce, signature })).status, 401, "A sign-in request worked twice");

  const started = Date.now();
  await request<Merchant>("/api/me", { name: "Fern & Pine" });
  const { vault } = await waitFor("merchant vault", async () => {
    const me = await request<Merchant>("/api/me");
    assert.notEqual(me.vaultStatus, "failed");
    return me.vaultStatus === "ready" ? me : undefined;
  });
  assert(vault);
  const vaultSeconds = Math.round((Date.now() - started) / 1000);
  const contract = new Contract(vault);
  assert.equal(scValToNative(await simulate(server, contract.call("owner"))), merchant.publicKey());

  /** A customer without an account buys the product with XLM, so these requests carry no cookie. */
  async function sell(product: Product, reference: string) {
    const checkout = await call(`/api/public/products/${product.id}/checkout`, { reference }, {});
    assert.equal(checkout.status, 201);
    const { invoiceId } = await checkout.json() as { invoiceId: string };
    const invoice = await request<InvoiceDetail>(`/api/invoices/${invoiceId}`);
    assert.equal(invoice.vault, vault);
    assert.equal(invoice.reference, reference);
    const found = await request<Invoice[]>(`/api/invoices?reference=${reference}`);
    assert.deepEqual(found.map(({ id }) => id), [invoiceId]);
    const quote = invoice.quotes?.find(({ token }) => token === XLM);
    assert(quote);
    const payment = await pay(server, invoice.address, BigInt(quote.amount));
    const paid = await waitFor("paid and converted order", async () => {
      const detail = await request<InvoiceDetail>(`/api/invoices/${invoiceId}`);
      assert.equal(detail.conversions[0]?.reason, undefined);
      return detail.status === "paid" && detail.conversions[0]?.status === "succeeded" ? detail : undefined;
    });
    return { invoiceId, payment, paid };
  }

  async function refundSale({ invoiceId, payment, paid }: Awaited<ReturnType<typeof sell>>) {
    const xlmOf = async () => scValToNative(await simulate(server,
      new Contract(XLM).call("balance", scAddress(payment.payer)))) as bigint;
    const before = await xlmOf();
    const prepared = await request<Refund>(`/api/invoices/${invoiceId}/refund`, {});
    assert.equal(prepared.to, payment.payer);
    assert.equal(prepared.payoutToken, XLM);
    const transaction = new Transaction(prepared.unsignedXdr!, Networks.TESTNET);
    transaction.sign(merchant);
    await submit(server, transaction);
    const refunded = await waitFor("refunded order", async () => {
      const detail = await request<InvoiceDetail>(`/api/invoices/${invoiceId}`);
      return detail.status === "refunded" ? detail : undefined;
    });
    const received = await xlmOf() - before;
    assert.equal(refunded.refunds[0].payoutAmount, received.toString());
    // Two swaps, each at most 1% from the market price, plus the pool's own fees inside that.
    assert(received >= BigInt(paid.payments[0].amount) * 95n / 100n, "The customer got back too little");
    return { refundTx: prepared.txHash, paidXlm: paid.payments[0].amount, refundedXlm: received.toString() };
  }

  const product = await request<Product>("/api/products", { name: "House blend, 250 g", priceUsd: "5000000" });
  const { invoiceId, payment, paid } = await sell(product, "order-1");
  // The second customer changes their mind and gets XLM back, although the vault now holds dollars.
  const refund = await refundSale(await sell(product, "order-2"));
  const { amountOut, outputToken, txHash } = paid.conversions[0];
  assert(amountOut && outputToken);
  const { balances } = await request<TreasuryBalances>("/api/balances");
  assert.equal(balances.find(({ token }) => token === outputToken)?.amount, amountOut);
  assert.equal((await call("/api/invoices", undefined, {})).status, 401);

  const [money, thief] = [scAmount(BigInt(amountOut)), scAddress(operator.publicKey())];
  for (const [name, operation] of [
    ["refund", contract.call("refund", thief, scAddress(outputToken), thief, money, nativeToScVal(BigInt(invoiceId), { type: "u64" }))],
    ["withdraw", contract.call("withdraw", scAddress(outputToken), thief, money)],
    ["set_operator", contract.call("set_operator", thief)],
    ["set_router", contract.call("set_router", scAddress(XLM))],
    ["set_token_key", contract.call("set_token_key", scAddress(XLM), scSymbol("USDC"))],
  ] as const) {
    await assert.rejects(signedOperation(server, operator, operation), `MuxPay's key could call ${name}`);
  }
  const trustline = await trustlineFor(server, merchant.publicKey(), outputToken);
  assert(trustline, "A new account should need a trustline");
  trustline.sign(merchant);
  await submit(server, trustline);
  assert.equal(await trustlineFor(server, merchant.publicKey(), outputToken), undefined);
  const withdrawal = await signedOperation(server, merchant,
    contract.call("withdraw", scAddress(outputToken), scAddress(merchant.publicKey()), money));
  assert.equal(String(scValToNative(await simulate(server,
    new Contract(outputToken).call("balance", scAddress(merchant.publicKey()))))), amountOut);

  console.log(JSON.stringify({
    merchant: merchant.publicKey(), vault, vaultSeconds, product: product.id, invoiceId,
    paymentTx: payment.txHash, conversionTx: txHash, received: amountOut, withdrawalTx: withdrawal.txHash, ...refund,
    blockedForMuxPay: ["refund", "withdraw", "set_operator", "set_router", "set_token_key"],
  }, null, 2));
}
