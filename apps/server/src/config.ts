import { resolve } from "node:path";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { SOROSWAP } from "@muxpay/sdk/network";
import { TESTNET_RPC, USDC, XLM } from "@muxpay/sdk/stellar";
import { loadEnv, root } from "../../../scripts/env";

export interface Config {
  vault: string;
  rpcUrl: string;
  acceptedTokens: string[];
  dbPath: string;
  port: number;
  apiKey: string;
  operator?: Keypair;
  webhook?: { url: string; secret: string };
  startLedger?: number;
  /** Tokens converted to the settlement token when they pay a USD invoice. */
  autoConvert?: string[];
  relayer?: Keypair;
  /** Present when merchants can get their own vault. */
  vaultDeploy?: { wasmHash: string; router: string };
  trustProxy?: boolean;
  treasury?: { guard: string; settlement: string; tokenKeys: Record<string, string> };
}

export function readConfig(): Config {
  loadEnv();
  const env = process.env;
  const vault = env.VAULT_ID || "";
  if (!StrKey.isValidContract(vault)) throw new Error("Set VAULT_ID or run npm run setup");
  const guard = env.PRICE_GUARD_ID;
  const settlement = env.SETTLEMENT_TOKEN;
  if ((guard || settlement) && (!guard || !settlement || !StrKey.isValidContract(guard) || !StrKey.isValidContract(settlement))) {
    throw new Error("Configure valid PRICE_GUARD_ID and SETTLEMENT_TOKEN together");
  }
  const tokenKeys: Record<string, string> = {};
  for (const entry of env.TOKEN_GUARD_KEYS?.split(",").filter((item) => item.trim()) ?? []) {
    const [token, asset, extra] = entry.trim().split("=");
    if (extra !== undefined || !StrKey.isValidContract(token) || !/^[a-zA-Z0-9_]{1,32}$/.test(asset ?? "")) {
      throw new Error("TOKEN_GUARD_KEYS must contain contract=asset entries");
    }
    tokenKeys[token] = asset;
  }
  const acceptedTokens = [...new Set(env.ACCEPTED_TOKENS?.trim()
    ? env.ACCEPTED_TOKENS.split(",").map((token) => token.trim())
    : [XLM, USDC, ...(settlement ? [settlement] : [])])];
  if (acceptedTokens.length > 25 || !acceptedTokens.every((token) => StrKey.isValidContract(token))) {
    throw new Error("ACCEPTED_TOKENS must list up to 25 contract IDs");
  }
  const port = Number(env.PORT || 8787);
  const startLedger = env.START_LEDGER ? Number(env.START_LEDGER) : undefined;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
  if (startLedger !== undefined && (!Number.isSafeInteger(startLedger) || startLedger < 1)) {
    throw new Error("Invalid START_LEDGER");
  }
  if (Boolean(env.WEBHOOK_URL) !== Boolean(env.WEBHOOK_SECRET)) {
    throw new Error("Set WEBHOOK_URL and WEBHOOK_SECRET together");
  }
  if (!env.API_KEY) throw new Error("Set API_KEY or run npm run setup");
  const operator = env.OPERATOR_SECRET ? Keypair.fromSecret(env.OPERATOR_SECRET) : undefined;
  const relayer = env.RELAYER_SECRET ? Keypair.fromSecret(env.RELAYER_SECRET) : undefined;
  if (relayer && relayer.publicKey() === operator?.publicKey()) throw new Error("Use a separate relayer key");
  const volatile = acceptedTokens.filter((token) => token !== settlement && token !== USDC &&
    (token === XLM || (tokenKeys[token] && tokenKeys[token] !== "USDC")));
  const dbPath = env.DB_PATH || "./muxpay.db";
  const wasmHash = env.VAULT_WASM_HASH;
  if (wasmHash && !/^[0-9a-f]{64}$/.test(wasmHash)) throw new Error("Invalid VAULT_WASM_HASH");
  const router = env.SOROSWAP_ROUTER_ID || SOROSWAP;
  return {
    vault, acceptedTokens, port, startLedger,
    treasury: guard && settlement ? { guard, settlement, tokenKeys } : undefined,
    rpcUrl: env.RPC_URL || TESTNET_RPC,
    dbPath: dbPath === ":memory:" ? dbPath : resolve(root, dbPath),
    apiKey: env.API_KEY,
    operator, relayer,
    vaultDeploy: wasmHash && operator && relayer && guard ? { wasmHash, router } : undefined,
    trustProxy: env.TRUST_PROXY === "true",
    autoConvert: settlement && operator && env.AUTO_CONVERT !== "false" ? volatile : undefined,
    webhook: env.WEBHOOK_URL && env.WEBHOOK_SECRET
      ? { url: new URL(env.WEBHOOK_URL).href, secret: env.WEBHOOK_SECRET }
      : undefined,
  };
}
