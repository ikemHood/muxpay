import { Keypair } from "@stellar/stellar-sdk";
import { invoiceAddress, parseInvoiceAddress } from "@muxpay/sdk";
import { isTokenAmount, XLM } from "@muxpay/sdk/stellar";
import { loadEnv } from "./env";
import { pay, testnet } from "./testnet";

loadEnv();
const [target, amount, token = XLM] = process.argv.slice(2);
if (!target || !isTokenAmount(amount)) {
  throw new Error("Usage: npx tsx scripts/pay.ts <invoiceId|W address> <amount in base units> [token]");
}
const payer = process.env.PAYER_SECRET ? Keypair.fromSecret(process.env.PAYER_SECRET) : undefined;
if (token !== XLM && !payer) throw new Error("Set PAYER_SECRET to a testnet account funded with the requested token.");
const address = /^\d{1,20}$/.test(target)
  ? invoiceAddress(process.env.VAULT_ID || "", BigInt(target))
  : target;
parseInvoiceAddress(address);
console.log(JSON.stringify({ address, ...await pay(testnet(), address, BigInt(amount), token, payer) }, null, 2));
