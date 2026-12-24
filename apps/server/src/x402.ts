import { Address, Networks, StrKey, Transaction, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import type { PaymentRequired, PaymentRequirements, VerifyResponse } from "@x402/core/types";
import { decodeTransferEvent, invoiceAddress, parseInvoiceAddress } from "@muxpay/sdk";
import { XLM, scAddress, scSymbol } from "@muxpay/sdk/stellar";
import { lockedValuation } from "@muxpay/sdk/quotes";
import { STELLAR_NETWORK } from "@muxpay/sdk/x402";
import type { Context } from "hono";
import { publicOrigin } from "./http";
import type { Config } from "./config";
import type { Store } from "./db";

export class MuxStellarFacilitator extends ExactStellarScheme {
  constructor(...args: ConstructorParameters<typeof ExactStellarScheme>) {
    super(...args);
    // Runtime dispatch in x402 2.35.0. All other validation stays in the stock scheme.
    Object.defineProperty(this, "validateSimulationEvents", { value: validateTransfer });
  }
}

export function validateTransfer(
  events: xdr.DiagnosticEvent[], from: string, destination: string, amount: bigint, asset: string,
): VerifyResponse | undefined {
  const invalid = { isValid: false, invalidReason: "invalid_exact_stellar_payload_transfer_event", payer: from };
  const muxed = StrKey.isValidMuxedContract(destination) ? parseInvoiceAddress(destination) : undefined;
  const transfers = events.filter((diagnostic) => diagnostic.event.type.name === "contract");
  if (transfers.length !== 1 || !transfers[0].inSuccessfulContractCall) return invalid;
  const event = transfers[0].event;
  const [name, sender, recipient] = event.body.v0.topics;
  const data = event.body.v0.data;
  if (!event.contractId || Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(event.contractId)).toString() !== asset ||
      name?.type !== "scvSymbol" || name.sym.toString() !== "transfer" ||
      sender?.type !== "scvAddress" || scValToNative(sender) !== from ||
      recipient?.type !== "scvAddress" || scValToNative(recipient) !== (muxed?.vault ?? destination)) return invalid;
  if (!muxed) return data.type === "scvI128" && scValToNative(data) === amount ? undefined : invalid;
  const fields = data.type === "scvMap" ? data.map : undefined;
  const field = (key: string) => fields?.find(({ key: name }) =>
    name.type === "scvSymbol" && name.sym.toString() === key)?.val;
  const paid = field("amount");
  const id = field("to_muxed_id");
  if (paid?.type !== "scvI128" || scValToNative(paid) !== amount ||
      id?.type !== "scvU64" || id.u64 !== muxed.invoiceId) return invalid;
}

interface Pending {
  invoice: string;
  hash: string;
  token: string;
  amount: string;
  payer: string;
  payTo: string;
  expires: number;
}

export function makeX402(server: rpc.Server, store: Store, config: Config, secret: string, maxFee: number) {
  const signer = createEd25519Signer(secret, STELLAR_NETWORK);
  if (signer.address === config.operator?.publicKey()) throw new Error("Use a separate facilitator key");
  if (!Number.isSafeInteger(maxFee) || maxFee <= 0) throw new Error("Invalid facilitator fee limit");
  store.db.exec(`CREATE TABLE IF NOT EXISTS x402_settlements (
    invoice TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, token TEXT NOT NULL, amount TEXT NOT NULL,
    payer TEXT NOT NULL, payTo TEXT NOT NULL, expires INTEGER NOT NULL
  )`);
  let settling = false;
  const pending = (id?: string) => (id === undefined
    ? store.db.prepare("SELECT * FROM x402_settlements ORDER BY rowid LIMIT 20").all()
    : store.db.prepare("SELECT * FROM x402_settlements WHERE invoice = ?").all(id)) as (Pending & Record<string, string | number>)[];
  const remove = (row: Pending) => store.db.prepare("DELETE FROM x402_settlements WHERE hash = ?").run(row.hash);

  async function reconcile(row: Pending) {
    const { vault } = store.merchants.ofInvoice(row.invoice)!;
    const result = await server.getTransaction(row.hash);
    if (result.status === "FAILED" ||
        (result.status === "NOT_FOUND" && result.latestLedgerCloseTime > row.expires)) {
      remove(row);
      return false;
    }
    if (result.status !== "SUCCESS") return false;
    let cursor: string | undefined;
    do {
      const response = await server.getEvents({
        ...(cursor ? { cursor } : { startLedger: result.ledger, endLedger: result.ledger + 1 }),
        filters: [{ type: "contract", contractIds: [row.token], topics: [[
          scSymbol("transfer").toXDR("base64"), scAddress(row.payer).toXDR("base64"), scAddress(vault).toXDR("base64"), "*",
        ]] }],
      });
      for (const event of response.events) {
        if (event.ledger !== result.ledger) return false;
        const payment = decodeTransferEvent(event);
        const expectedId = row.payTo === vault ? undefined : BigInt(row.invoice);
        if (payment?.txHash !== row.hash || payment.amount.toString() !== row.amount ||
            payment.token !== row.token || payment.from !== row.payer || payment.to !== vault ||
            payment.toMuxedId !== expectedId) continue;
        store.transaction(() => {
          store.payments.record({ ...payment, toMuxedId: BigInt(row.invoice) }, event.id, event.ledgerClosedAt);
          remove(row);
        });
        return true;
      }
      if (!response.events.length || cursor === response.cursor) return false;
      cursor = response.cursor;
    } while (cursor);
    return false;
  }

  return {
    async processPending() {
      if (settling) return;
      settling = true;
      try {
        for (const row of pending()) await reconcile(row);
      } finally {
        settling = false;
      }
    },
    async handle(c: Context, id: string) {
      const row = store.invoices.get(id);
      if (!row) return c.json({ error: "Invoice not found" }, 404);
      const receipt = () => c.json({ invoice: store.invoices.get(id), payments: store.payments.list(id) });
      if (row.status === "refunded") return c.json({ error: "Invoice refunded" }, 409);
      if (row.status === "paid" || row.status === "overpaid") return receipt();
      const [existing] = pending(id);
      if (existing) return c.json({ status: "settlement_pending", transaction: existing.hash }, 202);
      if (row.expiresAt <= Date.now()) return c.json({ error: "Invoice expired" }, 410);
      const { vault } = store.merchants.ofInvoice(id)!;
      const usd = store.invoices.usd(id);
      const quotes = usd ? lockedValuation(BigInt(row.amount), usd.quotes, usd.totals).dueQuotes
        : [{ token: row.token, amount: (BigInt(row.amount) - BigInt(row.paidAmount)).toString() }];
      const accepts: PaymentRequirements[] = quotes.filter(({ token }) => config.acceptedTokens.includes(token))
        .sort((a, b) => Number(b.token === XLM) - Number(a.token === XLM))
        .flatMap(({ token, amount }) => [vault, invoiceAddress(vault, BigInt(id))].map((payTo) => ({
          scheme: "exact", network: STELLAR_NETWORK, asset: token, amount, payTo,
          maxTimeoutSeconds: 30, extra: { areFeesSponsored: true },
        })));
      const required: PaymentRequired = { x402Version: 2, resource: { url: new URL(c.req.path, publicOrigin(c, config)).href }, accepts };
      const challenge = (reason?: string) => {
        c.header("PAYMENT-REQUIRED", encodePaymentRequiredHeader({ ...required, error: reason }));
        return c.json({ error: reason ?? "Payment required" }, 402);
      };
      const header = c.req.header("PAYMENT-SIGNATURE");
      if (!header) return challenge();
      if (settling) return c.json({ error: "Settlement in progress" }, 409);
      let payload;
      try {
        if (header.length > 64_000) return challenge("Payment header too large");
        payload = decodePaymentSignatureHeader(header);
      } catch {
        return challenge("Invalid payment header");
      }
      const match = payload?.accepted;
      const terms = accepts.find((item) => item.scheme === match?.scheme && item.network === match.network &&
        item.asset === match.asset && item.amount === match.amount && item.payTo === match.payTo &&
        item.maxTimeoutSeconds === match.maxTimeoutSeconds);
      if (!terms || payload.x402Version !== 2) return challenge("Payment terms changed");
      const transaction = payload.payload?.transaction;
      if (typeof transaction !== "string") return challenge("Invalid payment transaction");
      try {
        const tx = new Transaction(transaction, Networks.TESTNET);
        if (tx.operations[0]?.source || tx.extraSigners?.length || tx.ledgerBounds ||
            tx.minAccountSequence || tx.minAccountSequenceAge || tx.minAccountSequenceLedgerGap) {
          return challenge("Unsupported transaction preconditions");
        }
      } catch {
        return challenge("Invalid payment transaction");
      }
      settling = true;
      try {
        const facilitator = new MuxStellarFacilitator([{
          ...signer,
          async signTransaction(envelope, options) {
            if (row.expiresAt <= Date.now() + terms.maxTimeoutSeconds * 1000) {
              throw new Error("Invoice expires before the settlement deadline");
            }
            const signed = await signer.signTransaction(envelope, options);
            if (signed.error) return signed;
            const tx = new Transaction(signed.signedTxXdr, Networks.TESTNET);
            const op = tx.operations[0];
            if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw new Error("Unexpected settlement operation");
            const payer: string = Address.fromScVal(op.func.invokeContract.args[0]).toString();
            const current = store.invoices.get(id);
            const currentUsd = store.invoices.usd(id);
            const due = currentUsd
              ? lockedValuation(BigInt(row.amount), currentUsd.quotes, currentUsd.totals).dueQuotes
                .find(({ token }) => token === terms.asset)?.amount
              : current && (BigInt(current.amount) - BigInt(current.paidAmount)).toString();
            if (!current || current.status === "refunded" || due !== terms.amount) {
              throw new Error("Invoice changed during payment verification");
            }
            store.db.prepare("INSERT INTO x402_settlements VALUES (?, ?, ?, ?, ?, ?, ?)").run(
              id, Buffer.from(tx.hash()).toString("hex"), terms.asset, terms.amount, payer, terms.payTo,
              Number(tx.timeBounds!.maxTime),
            );
            return signed;
          },
        }], { rpcConfig: { url: config.rpcUrl }, maxTransactionFeeStroops: maxFee });
        const result = await facilitator.settle(payload, terms);
        const [journal] = pending(id);
        if (!journal) return challenge(result.errorReason);
        if (!await reconcile(journal)) {
          if (!pending(id).length) return challenge(result.errorReason ?? "Settlement failed");
          return c.json({ status: "settlement_pending", transaction: journal.hash }, 202);
        }
        c.header("PAYMENT-RESPONSE", encodePaymentResponseHeader({
          success: true, network: STELLAR_NETWORK, transaction: journal.hash, payer: journal.payer,
        }));
        return receipt();
      } catch {
        const [journal] = pending(id);
        if (journal) return c.json({ status: "settlement_pending", transaction: journal.hash }, 202);
        return c.json({ error: "Settlement unavailable" }, 503);
      } finally {
        settling = false;
      }
    },
  };
}
