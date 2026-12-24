import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Contract, StrKey, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import { TESTNET_RPC, XLM, isTokenAmount, scAddress, simulate } from "@muxpay/sdk/stellar";
import type { InvoiceDetail } from "@muxpay/sdk/types";
import { MuxStellarClient, STELLAR_NETWORK } from "@muxpay/sdk/x402";
import { fromUnits, toUnits } from "@muxpay/sdk/amount";
import { MAX_BYTES, request } from "./http";
import { amount, asset, readOnly, tool, writes } from "./tools";
import { simulateWalletTransfer, walletRejection, walletSigner } from "./wallet";

/** Tools for a paying agent: check the wallet, read payment terms and pay within its budget. */
export function payerTools(server: McpServer, env: NodeJS.ProcessEnv) {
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
    if (response.status !== 402 || !header || header.length > MAX_BYTES) throw new Error(`Payment endpoint returned HTTP ${response.status}`);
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
}
