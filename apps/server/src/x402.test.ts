import { DatabaseSync } from "node:sqlite";
import { Address, Contract, Keypair, Networks, StrKey, Account, TransactionBuilder, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { describe, expect, it, vi } from "vitest";
import { invoiceAddress, decodeTransferEvent } from "@muxpay/sdk";
import { TESTNET_RPC, XLM, transfer } from "@muxpay/sdk/stellar";
import { createApi } from "./api";
import { Store } from "./db";
import { makeX402, MuxStellarFacilitator, validateTransfer } from "./x402";

const vault = StrKey.encodeContract(Buffer.alloc(32, 1));
const from = Keypair.random().publicKey();
const mux = invoiceAddress(vault, 42n);
const symbol = (name: string) => nativeToScVal(name, { type: "symbol" });

function event(muxId: bigint) {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: true,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: new xdr.ContractId(StrKey.decodeContract(XLM)),
      type: xdr.ContractEventType.contract,
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({
        topics: [symbol("transfer"), new Address(from).toScVal(), new Address(vault).toScVal()],
        data: xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: symbol("amount"), val: nativeToScVal(10n, { type: "i128" }) }),
          new xdr.ScMapEntry({ key: symbol("to_muxed_id"), val: nativeToScVal(muxId, { type: "u64" }) }),
        ]),
      })),
    }),
  });
}

function setup() {
  const store = new Store(new DatabaseSync(":memory:"), vault, true);
  const config = { vault, acceptedTokens: [XLM], rpcUrl: TESTNET_RPC, dbPath: ":memory:", port: 8787, apiKey: "test" };
  const stellar = new rpc.Server(TESTNET_RPC);
  const settlement = makeX402(stellar, store, config, Keypair.random().secret(), 1_000_000);
  const api = createApi(store, config, async () => { throw new Error("Unused"); }, undefined, settlement);
  return { store, api, stellar, settlement };
}

describe("invoice x402", () => {
  it("requires the exact mux id and exactly one transfer", () => {
    expect(validateTransfer([event(42n)], from, mux, 10n, XLM)).toBeUndefined();
    expect(validateTransfer([event(43n)], from, mux, 10n, XLM)?.isValid).toBe(false);
    expect(validateTransfer([event(42n), event(42n)], from, mux, 10n, XLM)?.isValid).toBe(false);
    expect(validateTransfer([event(42n)], from, vault, 10n, XLM)?.isValid).toBe(false);
  });

  it("offers the remaining amount with C before W and records an event only once", async () => {
    const { store, api } = setup();
    const { id } = store.invoices.create("20", XLM, "", 60);
    const payment = { token: XLM, from, to: vault, ledger: 1, txHash: "hash", amount: 10n, asset: "native", toMuxedId: BigInt(id) };
    store.payments.record(payment, "event-1", new Date().toISOString());
    store.payments.record(payment, "event-1", new Date().toISOString());
    const path = `/api/invoices/${id}/x402`;
    const response = await api.request(path);
    expect(response.status).toBe(402);
    const { accepts } = decodePaymentRequiredHeader(response.headers.get("payment-required")!);
    expect(accepts.map(({ payTo, amount }) => [payTo, amount])).toEqual([
      [vault, "10"], [invoiceAddress(vault, BigInt(id)), "10"],
    ]);
    expect(store.payments.list(id)).toHaveLength(1);
    store.payments.record({ ...payment, txHash: "second" }, "event-2", new Date().toISOString());
    expect((await api.request(path)).status).toBe(200);
    store.db.prepare("UPDATE invoices SET status = 'refunded' WHERE id = ?").run(id);
    expect((await api.request(path)).status).toBe(409);
    const expired = store.invoices.create("20", XLM, "", -1).id;
    expect((await api.request(`/api/invoices/${expired}/x402`)).status).toBe(410);
    expect((await api.request("/api/invoices/0/x402")).status).toBe(404);
  });

  it("reconciles a persisted C payment from the RPC event after an ambiguous submission", async () => {
    const { store, api, stellar, settlement } = setup();
    const { id } = store.invoices.create("10", XLM, "", 60);
    const txHash = "c".repeat(64);
    store.db.prepare("INSERT INTO x402_settlements VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      id, txHash, XLM, "10", from, vault, Math.floor(Date.now() / 1000) + 30,
    );
    const path = `/api/invoices/${id}/x402`;
    const pending = await api.request(path);
    expect(pending.status).toBe(202);
    expect(await pending.json()).toMatchObject({ transaction: txHash });
    const now = new Date().toISOString();
    const rpcEvent = {
      id: "event-from-rpc", transactionIndex: 1, operationIndex: 1, type: "contract" as const, txHash, ledger: 1, ledgerClosedAt: now,
      contractId: new Contract(XLM),
      topic: [...event(42n).event.body.v0.topics, symbol("native")],
      value: nativeToScVal(10n, { type: "i128" }), inSuccessfulContractCall: true,
    };
    vi.spyOn(stellar, "getTransaction").mockResolvedValue({
      status: rpc.Api.GetTransactionStatus.SUCCESS, txHash, ledger: 1, createdAt: 1, applicationOrder: 1,
      feeBump: false, latestLedger: 1, latestLedgerCloseTime: 1, oldestLedger: 1,
      oldestLedgerCloseTime: 1,
      envelopeXdr: new TransactionBuilder(new Account(from, "0"), { fee: "100", networkPassphrase: Networks.TESTNET })
        .addOperation(transfer(XLM, from, vault, 10n)).setTimeout(30).build().toEnvelope(),
      resultXdr: new xdr.TransactionResult({ feeCharged: 100n, result: xdr.TransactionResultResult.txSuccess([]), ext: xdr.TransactionResultExt.v0() }),
      resultMetaXdr: xdr.TransactionMeta.operations([]), events: { transactionEventsXdr: [], contractEventsXdr: [] },
    });
    vi.spyOn(stellar, "getEvents").mockResolvedValue({
      events: [rpcEvent], latestLedger: 1, oldestLedger: 1, latestLedgerCloseTime: now, oldestLedgerCloseTime: now, cursor: "event-from-rpc",
    });
    await settlement.processPending();
    const decoded = decodeTransferEvent(rpcEvent)!;
    expect(decoded.toMuxedId).toBeUndefined();
    store.payments.record(decoded, rpcEvent.id, now);
    expect(store.payments.list(id)).toMatchObject([{ txHash, eventId: rpcEvent.id }]);
    expect((await api.request(path)).status).toBe(200);
  });

  it("does not start a second settlement for concurrent payers", async () => {
    const { store, api } = setup();
    const { id } = store.invoices.create("10", XLM, "", 60);
    const path = `/api/invoices/${id}/x402`;
    const challenge = await api.request(path);
    const required = decodePaymentRequiredHeader(challenge.headers.get("payment-required")!);
    const tx = new TransactionBuilder(new Account(from, "0"), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(transfer(XLM, from, vault, 10n)).setTimeout(30).build();
    const header = encodePaymentSignatureHeader({
      x402Version: 2, accepted: required.accepts[0], payload: { transaction: tx.toXdr() },
    });
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => { finish = resolve; });
    const settle = vi.spyOn(MuxStellarFacilitator.prototype, "settle").mockImplementation(async () => {
      await blocked;
      return { success: false, network: "stellar:testnet", transaction: "" };
    });
    const request = () => api.request(path, { headers: { "payment-signature": header } });
    const first = request();
    try {
      expect((await request()).status).toBe(409);
      expect(settle).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      await first;
      settle.mockRestore();
    }
  });

});
