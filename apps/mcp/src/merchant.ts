import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { XLM } from "@muxpay/sdk/stellar";
import type { InvoiceDetail, Refund, SweepResult } from "@muxpay/sdk/types";
import { fromUnits, toUnits } from "@muxpay/sdk/amount";
import { request } from "./http";
import { amount, asset, readOnly, tool, writes } from "./tools";

const id = z.string().regex(/^[1-9]\d{0,18}$/);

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

/** Tools for a merchant's agent: create, read and refund invoices, and preview conversions. */
export function merchantTools(server: McpServer, env: NodeJS.ProcessEnv) {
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
}
