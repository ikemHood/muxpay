import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Account, Contract, Keypair, Networks, Operation, StrKey, TransactionBuilder, authorizeEntry, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { createEd25519Signer } from "@x402/stellar";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import { TESTNET_RPC, XLM, isTokenAmount, scAddress, simulate, transfer } from "@muxpay/sdk/stellar";
import type { InvoiceDetail, Refund, SweepResult } from "@muxpay/sdk/types";
import { MuxStellarClient, STELLAR_NETWORK } from "@muxpay/sdk/x402";
import { fromUnits, toUnits } from "@muxpay/sdk/amount";

const limit = 256_000;
const asset = z.string().refine((token) => StrKey.isValidContract(token), "Supply a Stellar token contract ID");
const id = z.string().regex(/^[1-9]\d{0,18}$/);
const amount = z.string().max(48).describe("Decimal amount in human units, for example 12.50");

async function request<T>(url: string, options?: RequestInit) {
  if (!["http:", "https:"].includes(new URL(url).protocol)) throw new Error("Use an HTTP or HTTPS URL");
  const response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(60_000) });
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (reader) {
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        bytes += next.value.length;
        if (bytes > limit) throw new Error("Response exceeds the size limit");
        chunks.push(next.value);
      }
    } finally {
      await reader.cancel();
    }
  }
  const json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
  return { response, json };
}

function output(data: object) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

async function tool(work: () => Promise<object>) {
  try {
    return output(await work());
  } catch (error) {
    const message = error instanceof Error ? error.message : "Request failed";
    return { ...output({ error: message }), isError: true };
  }
}

function invoiceData(invoice: InvoiceDetail) {
  const quotes = (items: InvoiceDetail["quotes"]) => items?.map((quote) => ({
    ...quote, amount: fromUnits(quote.amount, quote.decimals),
  }));
  return {
    id: invoice.id, status: invoice.status, token: invoice.token, currency: invoice.currency,
    amount: fromUnits(invoice.amount), paidAmount: fromUnits(invoice.paidAmount),
    refundableAmount: invoice.refundableAmount === undefined ? undefined : fromUnits(invoice.refundableAmount),
    untrustedDescription: invoice.description, address: invoice.address,
    paymentUrl: new URL(`/api/invoices/${invoice.id}/x402`, invoice.payUri).href,
    quotes: quotes(invoice.quotes), dueQuotes: quotes(invoice.dueQuotes),
    paymentRefunds: invoice.paymentRefunds?.map(({ spend, ...payment }) => ({
      ...payment, spend: spend && { ...spend, amount: fromUnits(spend.amount) },
    })),
    payments: invoice.payments?.map((payment) => ({ ...payment, amount: fromUnits(payment.amount) })),
  };
}

export function walletSigner(wallet: string, secret: string) {
  const key = Keypair.fromSecret(secret);
  const signer = createEd25519Signer(secret, STELLAR_NETWORK);
  return {
    address: wallet,
    signAuthEntry: signer.signAuthEntry,
    authorizeEntry: (entry: Parameters<typeof authorizeEntry>[0], _signer: Parameters<typeof authorizeEntry>[1],
      expiration: number, network: string, address?: string) =>
      authorizeEntry(entry, async (_preimage, hash) => ({
        signatureScVal: xdr.ScVal.scvBytes(key.sign(hash)),
      }), expiration, network, address),
  };
}

export function makeMcp(env: NodeJS.ProcessEnv) {
  const server = new McpServer({ name: "muxpay", version: "0.1.0" });
  const readOnly = { readOnlyHint: true, destructiveHint: false };
  const writes = { readOnlyHint: false, destructiveHint: true };
  if (env.MUXPAY_ROLE === "merchant") {
    const { MUXPAY_URL: url, MUXPAY_API_KEY: key } = env;
    if (!url || !key) throw new Error("Set MUXPAY_URL and MUXPAY_API_KEY");
    async function api<T>(path: string, body?: object): Promise<T> {
      const { response, json } = await request<T>(new URL(path, url).href, {
        method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      });
      if (!response.ok) throw new Error(`Merchant API returned HTTP ${response.status}`);
      return json;
    }
    server.registerTool("create_invoice", {
      description: "Create a token invoice or lock USD quotes for the accepted tokens.",
      inputSchema: { amount, token: asset.optional(), currency: z.literal("USD").optional(), description: z.string().max(1000).optional(),
        reference: z.string().max(200).optional().describe("Your own order number") },
      annotations: { readOnlyHint: false, destructiveHint: false },
    }, (args) => tool(async () => invoiceData(await api<InvoiceDetail>("/api/invoices", {
      ...args, ...(args.currency ? { amountUsd: toUnits(args.amount) } : { amount: toUnits(args.amount) }),
    }))));
    server.registerTool("get_invoice", {
      description: "Read an invoice and its confirmed payments.", inputSchema: { id }, annotations: readOnly,
    }, ({ id }) => tool(async () => invoiceData(await api<InvoiceDetail>(`/api/invoices/${id}`))));
    server.registerTool("list_invoices", {
      description: "List invoices and payment statuses.", annotations: readOnly,
    }, () => tool(async () => ({ invoices: (await api<InvoiceDetail[]>("/api/invoices")).map(invoiceData) })));
    server.registerTool("refund_invoice", {
      description: "Refund the customer. Token invoices take an optional amount. USD invoices return one whole payment, chosen with eventId from paymentRefunds when there are several.",
      inputSchema: { id, amount: amount.optional(), eventId: z.string().max(200).optional() }, annotations: writes,
    }, ({ id, amount, eventId }) => tool(async () => {
      const refund = await api<Refund>(`/api/invoices/${id}/refund`, { amount: amount && toUnits(amount), eventId });
      return { ...refund, amount: fromUnits(refund.amount) };
    }));
    server.registerTool("check_conversion", {
      description: "Preview a vault conversion with the price guard.",
      inputSchema: { amount, token: asset.optional(), route: z.enum(["demo", "soroswap-usdc"]).optional() }, annotations: readOnly,
    }, ({ amount, token = XLM, route }) => tool(async () => {
      const preview = await api<SweepResult>("/api/sweep/preview", { token, amount: toUnits(amount), route });
      return {
        settlement: preview.settlement.token, reason: preview.reason,
        decision: preview.decision && {
          ...preview.decision, fairOut: fromUnits(preview.decision.fairOut, preview.settlement.decimals), minOut: fromUnits(preview.decision.minOut, preview.settlement.decimals),
          poolOut: fromUnits(preview.decision.poolOut, preview.settlement.decimals),
        },
      };
    }));
    return server;
  }
  if (env.MUXPAY_ROLE !== "payer") throw new Error("Set MUXPAY_ROLE to merchant or payer");
  const { AGENT_WALLET_ID: wallet, AGENT_SECRET: secret } = env;
  if (!wallet || !StrKey.isValidContract(wallet) || !secret) throw new Error("Set AGENT_WALLET_ID and AGENT_SECRET");
  const url = env.RPC_URL || TESTNET_RPC;
  const stellar = new rpc.Server(url, { timeout: 15_000 });
  const contract = new Contract(wallet);
  const client = new MuxStellarClient(walletSigner(wallet, secret), { url });
  const read = async (operation: xdr.Operation) => scValToNative(await simulate(stellar, operation));
  const decimals = async (token: string) => {
    const places = await read(new Contract(token).call("decimals")) as number;
    if (!Number.isInteger(places) || places < 0 || places > 38) throw new Error("Unsupported token decimals");
    return places;
  };
  const walletBudget = (token: string) => read(contract.call("budget", scAddress(token))) as Promise<
    { limit: bigint; spent: bigint; remaining: bigint; resets_at: bigint } | null
  >;
  async function getTerms(url: string) {
    const { response } = await request<object>(url);
    if (response.status === 200 || response.status === 202) return { status: response.status };
    const header = response.headers.get("PAYMENT-REQUIRED");
    if (response.status !== 402 || !header || header.length > limit) throw new Error(`Payment endpoint returned HTTP ${response.status}`);
    const terms = decodePaymentRequiredHeader(header);
    if (terms.x402Version !== 2 || !Array.isArray(terms.accepts)) throw new Error("Expected x402 v2 terms");
    return { status: 402, terms };
  }
  const eligible = (terms: PaymentRequired) => terms.accepts.filter((item) =>
    item.scheme === "exact" && item.network === STELLAR_NETWORK &&
    StrKey.isValidContract(item.asset) && isTokenAmount(item.amount) && item.extra?.areFeesSponsored === true &&
    Number.isInteger(item.maxTimeoutSeconds) && item.maxTimeoutSeconds > 0 && item.maxTimeoutSeconds <= 60 &&
    (StrKey.isValidMuxedContract(item.payTo) || StrKey.isValidContract(item.payTo)));
  const urlSchema = z.string().url();
  server.registerTool("wallet_status", {
    description: "Read wallet balances and spending budgets. Defaults to XLM.",
    inputSchema: { tokens: z.array(asset).min(1).max(8).optional() }, annotations: readOnly,
  }, ({ tokens = [XLM] }) => tool(async () => ({
    wallet, paused: await read(contract.call("paused")),
    balances: await Promise.all(tokens.map(async (token) => {
      const [balance, budget, places] = await Promise.all([
        read(new Contract(token).call("balance", scAddress(wallet))) as Promise<bigint>, walletBudget(token), decimals(token),
      ]);
      return { token, balance: fromUnits(balance, places), budget: budget && {
        limit: fromUnits(budget.limit, places), spent: fromUnits(budget.spent, places), remaining: fromUnits(budget.remaining, places),
        resetsAt: budget.resets_at.toString(),
      } };
    })),
  })));
  server.registerTool("get_payment_terms", {
    description: "Read testnet x402 payment options without signing.",
    inputSchema: { url: urlSchema }, annotations: readOnly,
  }, ({ url }) => tool(async () => {
    const result = await getTerms(url);
    const options = result.terms ? eligible(result.terms) : [];
    const tokenDecimals = new Map(await Promise.all([...new Set(options.map(({ asset }) => asset))]
      .map(async (asset) => [asset, await decimals(asset)] as const)));
    return { status: result.status, accepts: options.map((terms) => ({
      ...terms, amount: fromUnits(terms.amount, tokenDecimals.get(terms.asset)!),
    })) };
  }));
  server.registerTool("pay_invoice", {
    description: "Pay a testnet invoice from the agent wallet up to the required maximum.",
    inputSchema: { url: urlSchema, token: asset, max_amount: amount }, annotations: writes,
  }, ({ url, token, max_amount }) => tool(async () => {
    const result = await getTerms(url);
    if (!result.terms) return { status: result.status };
    const options = eligible(result.terms).filter((terms) => terms.asset === token);
    const chosen = options.find((terms) => StrKey.isValidMuxedContract(terms.payTo)) ?? options[0];
    if (!chosen) throw new Error("No eligible payment terms for this token");
    const places = await decimals(token);
    const maximum = BigInt(toUnits(max_amount, places));
    if (BigInt(chosen.amount) > maximum) throw new Error("Payment exceeds max_amount");
    let signed;
    try {
      signed = await client.createPaymentPayload(2, chosen);
    } catch {
      const diagnostic = await simulateWalletTransfer(stellar, wallet, secret, chosen.asset, chosen.payTo, BigInt(chosen.amount));
      throw new Error(walletRejection(diagnostic) ?? "Stellar payment simulation failed");
    }
    const { response, json } = await request<{ error?: unknown; transaction?: string; payments?: InvoiceDetail["payments"] }>(url, { headers: {
      "PAYMENT-SIGNATURE": encodePaymentSignatureHeader({
        ...signed, accepted: chosen, resource: result.terms.resource,
      }),
    } });
    if (!response.ok) {
      // The endpoint is untrusted, so pass on only a short, plain reason.
      const reason = typeof json.error === "string" && /^[\w .-]{1,100}$/.test(json.error) ? `: ${json.error}` : "";
      throw new Error(`Payment endpoint returned HTTP ${response.status}${reason}`);
    }
    return {
      status: response.status, token, amount: fromUnits(chosen.amount, places), payTo: chosen.payTo,
      transaction: response.status === 202 ? json.transaction : json.payments?.at(-1)?.txHash,
    };
  }));
  return server;
}

// The host wraps a rejected custom-account authorization in Auth/InvalidAction.
// Read the contract error from the signed simulation's diagnostic events.
export async function simulateWalletTransfer(
  stellar: rpc.Server, wallet: string, secret: string, token: string, to: string, amount: bigint,
) {
  const source = new Account(StrKey.encodeEd25519PublicKey(Buffer.alloc(32)), "0");
  const build = (operation: xdr.Operation) => new TransactionBuilder(source, {
    fee: "100", networkPassphrase: Networks.TESTNET,
  }).addOperation(operation).setTimeout(30).build();
  const tx = build(transfer(token, wallet, to, amount));
  const first = await stellar.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(first) || !first.result?.auth.length) return first;
  const signer = walletSigner(wallet, secret);
  const auth = await Promise.all(first.result.auth.map((entry) => signer.authorizeEntry(
    entry, Keypair.fromSecret(secret), first.latestLedger + 6, Networks.TESTNET, wallet,
  )));
  const op = tx.operations[0];
  if (op.type !== "invokeHostFunction") throw new Error("Expected wallet transfer");
  return stellar.simulateTransaction(build(Operation.invokeHostFunction({ ...op, auth })));
}

export function walletRejection(result: rpc.Api.SimulateTransactionResponse): string | undefined {
  if (!rpc.Api.isSimulationError(result)) return undefined;
  const codes = ["", "BudgetExceeded", "MerchantNotAllowed", "NotAllowed", "Paused", "NoBudget"];
  for (const diagnostic of result.events) {
    const body = diagnostic.event.body.v0;
    for (const value of [...body.topics, body.data]) {
      if (value.type === "scvError" && value.error.type === "sceContract" && codes[value.error.contractCode]) {
        return codes[value.error.contractCode];
      }
    }
  }
}
