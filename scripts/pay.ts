import { Contract, Keypair, scValToNative } from "@stellar/stellar-sdk";
import { invoiceAddress, parseInvoiceAddress } from "@muxpay/sdk";
import { toUnits } from "@muxpay/sdk/amount";
import { simulate, XLM } from "@muxpay/sdk/stellar";
import { loadEnv } from "./env";
import { pay, testnet } from "./testnet";

loadEnv();
const [target, amount, token = XLM] = process.argv.slice(2);
if (!target || !amount) {
  throw new Error("Usage: npx tsx scripts/pay.ts <invoiceId|W address> <amount, e.g. 12.50> [token]");
}
const payer = process.env.PAYER_SECRET ? Keypair.fromSecret(process.env.PAYER_SECRET) : undefined;
if (token !== XLM && !payer) throw new Error("Set PAYER_SECRET to a testnet account funded with the requested token.");
const address = /^\d{1,20}$/.test(target)
  ? invoiceAddress(process.env.VAULT_ID || "", BigInt(target))
  : target;
parseInvoiceAddress(address);
const server = testnet();
const decimals = Number(scValToNative(await simulate(server, new Contract(token).call("decimals"))));
const units = BigInt(toUnits(amount, decimals));
console.log(JSON.stringify({ address, ...await pay(server, address, units, token, payer) }, null, 2));
