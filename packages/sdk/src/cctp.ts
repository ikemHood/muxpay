import { StrKey } from "@stellar/stellar-sdk";

// Circle CCTP v2 testnet. Anyone may complete a delivery by calling mint_and_forward on the forwarder.
export const CCTP_FORWARDER = "CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ";
export const CCTP_TRANSMITTER = "CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY";
export const IRIS_API = "https://iris-api-sandbox.circle.com";
export const STELLAR_DOMAIN = 27;
export const ARC_DOMAIN = 26;
export const ARC_RPC = "https://rpc.testnet.arc.io";
export const ARC_USDC = "0x3600000000000000000000000000000000000000";
export const ARC_TOKEN_MESSENGER = "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA";

const HEADER = 148;
const HOOK = HEADER + 228;

export function bytesToHex(bytes: Uint8Array): `0x${string}` {
  return `0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function hexToBytes(hex: string) {
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(hex)) throw new Error("Expected 0x-prefixed hex");
  return Uint8Array.from(hex.slice(2).match(/../g) ?? [], (byte) => parseInt(byte, 16));
}

/** Both mintRecipient and destinationCaller must be this value, or the burned USDC cannot be recovered. */
export const forwarderBytes32 = bytesToHex(StrKey.decodeContract(CCTP_FORWARDER));

/**
 * Circle's forwarder cannot parse W addresses, so the vault's C address receives the USDC and the
 * invoice ID follows it in the bytes Circle reserves for integrators.
 */
export function invoiceHook(vault: string, invoiceId: bigint): Uint8Array {
  if (!StrKey.isValidContract(vault)) throw new Error("Expected a vault C address");
  if (invoiceId < 0n || invoiceId > (1n << 64n) - 1n) throw new RangeError("Invoice ID must fit u64");
  const recipient = new TextEncoder().encode(vault);
  const hook = new Uint8Array(32 + recipient.length + 8);
  const view = new DataView(hook.buffer);
  view.setUint32(28, recipient.length);
  hook.set(recipient, 32);
  view.setBigUint64(32 + recipient.length, invoiceId);
  return hook;
}

/** Stellar USDC has seven decimals and CCTP has six. Round up so the payment covers the invoice. */
export const toCctpUnits = (stellarUnits: bigint) => (stellarUnits + 9n) / 10n;

export function parseCctpMessage(message: Uint8Array) {
  if (message.length < HOOK + 32) throw new Error("CCTP message is too short");
  const view = new DataView(message.buffer, message.byteOffset, message.byteLength);
  const word = (offset: number) => bytesToHex(message.subarray(offset, offset + 32));
  const length = view.getUint32(HOOK + 28);
  const end = HOOK + 32 + length;
  if (view.getUint32(0) !== 1 || view.getUint32(HEADER) !== 1 || view.getUint32(HOOK + 24) !== 0 || end > message.length) {
    throw new Error("Unsupported CCTP message");
  }
  return {
    sourceDomain: view.getUint32(4),
    destinationDomain: view.getUint32(8),
    nonce: message.slice(12, 44),
    recipient: word(76),
    destinationCaller: word(108),
    mintRecipient: word(HEADER + 36),
    /** Net amount minted on Stellar, in seven-decimal units. */
    minted: (BigInt(word(HEADER + 68)) - BigInt(word(HEADER + 164))) * 10n,
    forwardRecipient: new TextDecoder().decode(message.subarray(HOOK + 32, end)),
    invoiceId: message.length === end + 8 ? view.getBigUint64(end) : undefined,
  };
}
