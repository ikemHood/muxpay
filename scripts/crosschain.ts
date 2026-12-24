import assert from "node:assert/strict";
import { Asset, BASE_FEE, Contract, Keypair, Networks, Operation, scValToNative, TransactionBuilder, nativeToScVal } from "@stellar/stellar-sdk";
import { createPublicClient, createWalletClient, erc20Abi, http, pad, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { arcTestnet } from "viem/chains";
import {
  ARC_DOMAIN, ARC_TOKEN_MESSENGER, ARC_USDC, bytesToHex, forwarderBytes32, invoiceHook, STELLAR_DOMAIN, toCctpUnits,
} from "@muxpay/sdk/cctp";
import type { Health, Invoice, InvoiceDetail } from "@muxpay/sdk/types";
import { SOROSWAP } from "@muxpay/sdk/network";
import { scAddress, scAmount, scPath, scU32, simulate, submit, USDC, XLM } from "@muxpay/sdk/stellar";
import { waitFor } from "./e2e";
import { loadEnv, saveEnv } from "./env";
import { fund, signedOperation, testnet } from "./testnet";

// Only this script buys its own USDC and sends it out of Stellar, so these are not in the SDK.
const STELLAR_TOKEN_MESSENGER = "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP";

loadEnv();
const server = testnet();
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

// Throwaway testnet keys, kept in the gitignored .env.
function secret(name: string, make: () => string) {
  const value = process.env[name] || make();
  if (!process.env[name]) saveEnv({ [name]: value });
  return value;
}
const stellarKey = Keypair.fromSecret(secret("CROSSCHAIN_STELLAR_SECRET", () => Keypair.random().secret()));
const arcAccount = privateKeyToAccount(secret("CROSSCHAIN_ARC_KEY", generatePrivateKey) as `0x${string}`);
const arc = createPublicClient({ chain: arcTestnet, transport: http() });
const wallet = createWalletClient({ chain: arcTestnet, transport: http(), account: arcAccount });
const arcBalance = () => arc.readContract({ address: ARC_USDC, abi: erc20Abi, functionName: "balanceOf", args: [arcAccount.address] });

/** Buys testnet USDC with friendbot XLM and has Circle deliver it to the payer on Arc. */
async function fundArc() {
  await fund(server, stellarKey);
  const issuer = (scValToNative(await simulate(server, new Contract(USDC).call("name"))) as string).split(":")[1];
  const trust = new TransactionBuilder(await server.getAccount(stellarKey.publicKey()), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.changeTrust({ asset: new Asset("USDC", issuer) })).setTimeout(60).build();
  trust.sign(stellarKey);
  await submit(server, trust);
  const deadline = nativeToScVal(BigInt(Math.floor(Date.now() / 1000) + 300), { type: "u64" });
  const swap = await signedOperation(server, stellarKey, new Contract(SOROSWAP).call("swap_exact_tokens_for_tokens",
    scAmount(500_000_000n), scAmount(1n), scPath([XLM, USDC]), scAddress(stellarKey.publicKey()), deadline));
  console.log("Bought USDC", swap.txHash);
  const amount = 100_000_000n;
  const { sequence } = await server.getLatestLedger();
  await signedOperation(server, stellarKey, new Contract(USDC).call("approve",
    scAddress(stellarKey.publicKey()), scAddress(STELLAR_TOKEN_MESSENGER), scAmount(amount), scU32(sequence + 1000)));
  const hook = Buffer.alloc(32);
  hook.write("cctp-forward");
  const bytes = (hex: string) => nativeToScVal(Buffer.from(hex.replace("0x", ""), "hex"), { type: "bytes" });
  const burn = await signedOperation(server, stellarKey, new Contract(STELLAR_TOKEN_MESSENGER).call("deposit_for_burn_with_hook",
    scAddress(stellarKey.publicKey()), scAmount(amount), scU32(ARC_DOMAIN), bytes(pad(arcAccount.address)), scAddress(USDC),
    bytes("00".repeat(32)), scAmount(500_000n), scU32(1000), nativeToScVal(hook, { type: "bytes" })));
  console.log("Burned on Stellar", burn.txHash);
  for (let i = 0; i < 60 && await arcBalance() === 0n; i++) await wait(5000);
}

async function payFromArc(vault: string, invoiceId: string, amount: bigint) {
  const approve = await wallet.writeContract({ address: ARC_USDC, abi: erc20Abi, functionName: "approve", args: [ARC_TOKEN_MESSENGER, amount] });
  await arc.waitForTransactionReceipt({ hash: approve });
  const burn = await wallet.writeContract({
    address: ARC_TOKEN_MESSENGER, functionName: "depositForBurnWithHook",
    abi: parseAbi(["function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)"]),
    args: [amount, STELLAR_DOMAIN, forwarderBytes32, ARC_USDC, forwarderBytes32, 0n, 2000, bytesToHex(invoiceHook(vault, BigInt(invoiceId)))],
  });
  if ((await arc.waitForTransactionReceipt({ hash: burn })).status !== "success") throw new Error(`Arc transfer failed: ${burn}`);
  return burn;
}

export async function runCrossChainDemo(baseUrl: string, apiKey: string) {
  const request = async <T>(path: string, body?: object, key?: string): Promise<T> => {
    const response = await fetch(new URL(path, baseUrl), {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: key ? { Authorization: `Bearer ${key}` } : undefined,
    });
    if (!response.ok) throw new Error(`${path} HTTP ${response.status}: ${await response.text()}`);
    return response.json() as Promise<T>;
  };
  const health = await request<Health>("/api/health");
  assert(health.crossChainEnabled, "Run setup to create the relayer key");
  if (await arcBalance() < 1_000_000n) await fundArc();
  const invoice = await request<Invoice>("/api/invoices", {
    currency: "USD", amountUsd: "5000000", description: "Paid from Arc",
  }, apiKey);
  const quote = invoice.quotes?.find(({ token }) => token === USDC);
  assert(quote);
  const started = Date.now();
  const burnTxHash = await payFromArc(health.vault, invoice.id, toCctpUnits(BigInt(quote.amount)));
  // The payer has no API key, so this request carries none.
  await request(`/api/invoices/${invoice.id}/crosschain`, { sourceDomain: ARC_DOMAIN, burnTxHash });
  const paid = await waitFor("payment from Arc", async () => {
    const detail = await request<InvoiceDetail>(`/api/invoices/${invoice.id}`);
    assert(detail.crossChain[0].status !== "failed", detail.crossChain[0].error);
    return detail.status === "paid" && detail.crossChain[0].status === "delivered" ? detail : undefined;
  }, 180_000);
  assert.equal(paid.payments.length, 1);
  assert.equal(paid.payments[0].token, USDC);
  assert.equal(paid.payments[0].txHash, paid.crossChain[0].txHash);
  assert.equal(paid.conversions.length, 0);
  console.log(JSON.stringify({
    invoiceId: invoice.id, arcTx: burnTxHash, stellarTx: paid.payments[0].txHash,
    received: paid.payments[0].amount, seconds: Math.round((Date.now() - started) / 1000),
  }, null, 2));
}
