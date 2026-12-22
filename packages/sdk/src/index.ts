import { createHmac, timingSafeEqual } from "node:crypto";
import { Address, encodeMuxedContractAddress, StrKey } from "@stellar/stellar-sdk";
import type { rpc } from "@stellar/stellar-sdk";

export function invoiceAddress(vault: string, invoiceId: bigint): string {
  if (!StrKey.isValidContract(vault)) throw new Error("Expected a vault C address");
  if (invoiceId < 0n || invoiceId > (1n << 64n) - 1n) throw new RangeError("Invoice ID must fit u64");
  return encodeMuxedContractAddress(vault, invoiceId.toString());
}

export function parseInvoiceAddress(w: string): { vault: string; invoiceId: bigint } {
  if (!StrKey.isValidMuxedContract(w)) throw new Error("Expected a muxed contract W address");
  const raw = StrKey.decodeMuxedContract(w);
  return {
    vault: StrKey.encodeContract(raw.subarray(0, 32)),
    invoiceId: new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(32),
  };
}

export interface TransferEvent {
  txHash: string;
  ledger: number;
  from: string;
  to: string;
  toMuxedId?: bigint;
  amount: bigint;
  token: string;
  asset: string;
}

export function decodeTransferEvent(event: rpc.Api.EventResponse): TransferEvent | null {
  const [name, from, to, asset] = event.topic;
  if (event.type !== "contract" || !event.contractId || event.topic.length !== 4 ||
      name.type !== "scvSymbol" || name.sym.toString() !== "transfer" ||
      from.type !== "scvAddress" || to.type !== "scvAddress" ||
      (asset.type !== "scvString" && asset.type !== "scvSymbol")) return null;

  const fields = event.value.type === "scvMap" ? event.value.map ?? [] : [];
  const field = (name: string) => fields.find((entry) =>
    entry.key.type === "scvSymbol" && entry.key.sym.toString() === name
  )?.val;
  const amount = fields.length ? field("amount") : event.value;
  const id = field("to_muxed_id");
  if (amount?.type !== "scvI128" || (id && id.type !== "scvU64")) return null;

  return {
    txHash: event.txHash,
    ledger: event.ledger,
    from: Address.fromScVal(from).toString(),
    to: Address.fromScVal(to).toString(),
    toMuxedId: id?.u64,
    amount: (amount.i128.hi << 64n) + amount.i128.lo,
    token: event.contractId.contractId(),
    asset: asset.value.toString(),
  };
}

function digest(secret: string, body: string, timestamp: string): Buffer {
  return createHmac("sha256", secret).update(timestamp).update(".").update(body).digest();
}

export function signWebhook(secret: string, body: string): string {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return `t=${timestamp},v1=${digest(secret, body, timestamp).toString("hex")}`;
}

export function verifyWebhook(secret: string, body: string, header: string): boolean {
  const parts = /^t=(\d{1,16}),v1=([a-f\d]{64})$/.exec(header);
  if (!parts) return false;
  const [, timestamp, signature] = parts;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;
  return timingSafeEqual(digest(secret, body, timestamp), Buffer.from(signature, "hex"));
}
