import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Contract, Keypair, nativeToScVal, scValToNative } from "@stellar/stellar-sdk";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { wrapFetchWithPayment, x402Client, decodePaymentResponseHeader } from "@x402/fetch";
import { XLM, scAddress, scAmount, simulate } from "@muxpay/sdk/stellar";
import type { WebhookEvent } from "@muxpay/sdk/types";
import { invoiceAddress } from "@muxpay/sdk";
import { STELLAR_NETWORK } from "@muxpay/sdk/x402";
import { simulateWalletTransfer, walletRejection } from "../apps/mcp/src/server";
import { waitFor } from "./e2e";
import { root } from "./env";
import { fund, signedOperation, testnet } from "./testnet";

export async function runAgentDemo(baseUrl: string, events: WebhookEvent[], apiKey: string) {
  const { AGENT_WALLET_ID: id, AGENT_SECRET: agent, OPERATOR_SECRET: operator, VAULT_ID: vault, RPC_URL } = process.env;
  assert(id && agent && operator && vault, "Run deployment before the agent demo");
  const server = testnet();
  const wallet = new Contract(id);
  const owner = Keypair.fromSecret(operator);
  const classic = Keypair.random();
  const funding = fund(server, classic);
  const merchant = new Client({ name: "muxpay-demo-merchant", version: "1.0.0" });
  const payer = new Client({ name: "muxpay-demo-payer", version: "1.0.0" });
  const transport = (env: Record<string, string>) => new StdioClientTransport({
    command: process.execPath, args: ["--import", "tsx", "apps/mcp/src/main.ts"], cwd: root, env, stderr: "inherit",
  });
  const call = async <T>(client: Client, name: string, args: Record<string, string>): Promise<T> => {
    const result = await client.callTool({ name, arguments: args });
    assert(Array.isArray(result.content));
    const item = result.content[0];
    assert(item.type === "text" && typeof item.text === "string");
    const data = JSON.parse(item.text);
    assert(!result.isError, data.error);
    return data as T;
  };
  try {
    await Promise.all([
      merchant.connect(transport({ MUXPAY_ROLE: "merchant", MUXPAY_URL: baseUrl, MUXPAY_API_KEY: apiKey })),
      payer.connect(transport({ MUXPAY_ROLE: "payer", AGENT_WALLET_ID: id, AGENT_SECRET: agent, ...(RPC_URL && { RPC_URL }) })),
    ]);
    const [merchantTools, payerTools] = await Promise.all([merchant.listTools(), payer.listTools()]);
    assert.equal(merchantTools.tools.length, 5);
    assert.equal(payerTools.tools.length, 3);
    assert(!merchantTools.tools.some(({ name }) => name === "pay_invoice"));
    assert(!payerTools.tools.some(({ name }) => name === "create_invoice"));
    const [invoice, cInvoice, budget] = await Promise.all([
      call<{ id: string; paymentUrl: string }>(merchant, "create_invoice", { amount: "0.50", currency: "USD" }),
      call<{ id: string; paymentUrl: string }>(merchant, "create_invoice", { amount: "0.1", token: XLM }),
      simulate(server, wallet.call("budget", scAddress(XLM))).then((value) =>
        scValToNative(value) as { spent: bigint }),
    ]);
    await signedOperation(server, owner, wallet.call("set_budget", scAddress(XLM),
      scAmount(budget.spent + 200_000_000n), nativeToScVal(86_400n, { type: "u64" })));
    const payment = await call<{ status: number; payTo: string; transaction: string }>(payer, "pay_invoice", {
      url: invoice.paymentUrl, token: XLM, max_amount: "10",
    });
    assert([200, 202].includes(payment.status));
    assert.equal(payment.payTo, invoiceAddress(vault, BigInt(invoice.id)));
    const webhook = await waitFor("signed agent payment webhook", async () =>
      events.find((event) => event.invoiceId === invoice.id && event.type === "invoice.paid"));
    assert.equal(webhook.txHash, payment.transaction);
    const status = await call<{ status: string }>(merchant, "get_invoice", { id: invoice.id });
    assert.equal(status.status, "paid");

    const token = new Contract(XLM);
    const balance = () => simulate(server, token.call("balance", scAddress(id))).then(scValToNative);
    const before = await balance();
    const [overBudget, otherMerchant] = await Promise.all([
      simulateWalletTransfer(server, id, agent, XLM, payment.payTo, 210_000_000n),
      simulateWalletTransfer(server, id, agent, XLM, classic.publicKey(), 1_000_000n),
    ]);
    assert.equal(walletRejection(overBudget), "BudgetExceeded");
    assert.equal(walletRejection(otherMerchant), "MerchantNotAllowed");
    assert.equal(await balance(), before);
    await funding;
    const fetchWithPayment = wrapFetchWithPayment(fetch, new x402Client().setSpendControls({
      allowedAssets: [{ network: STELLAR_NETWORK, asset: XLM, maxAmountPerPayment: "1000000" }],
    }).register(
      STELLAR_NETWORK, new ExactStellarScheme(createEd25519Signer(classic.secret(), STELLAR_NETWORK), { url: RPC_URL }),
    ));
    const paid = await fetchWithPayment(cInvoice.paymentUrl);
    assert.equal(paid.status, 200, await paid.clone().text());
    const settled = decodePaymentResponseHeader(paid.headers.get("PAYMENT-RESPONSE")!);
    const cWebhook = await waitFor("signed C payment webhook", async () =>
      events.find((event) => event.invoiceId === cInvoice.id && event.type === "invoice.paid"));
    assert.equal(cWebhook.txHash, settled.transaction);
    console.log(JSON.stringify({
      agentWallet: id, agentPaymentTx: webhook.txHash, classicPaymentTx: settled.transaction,
      rejections: ["BudgetExceeded", "MerchantNotAllowed"],
    }));
  } finally {
    await Promise.allSettled([merchant.close(), payer.close(), funding]);
  }
}
