import { Networks, StrKey, Transaction, rpc } from "@stellar/stellar-sdk";
import { StellarWalletsKit } from "@creit.tech/stellar-wallets-kit/sdk";
import { VarialModule } from "@creit.tech/stellar-wallets-kit/modules/varial";
import { Networks as WalletNetworks } from "@creit.tech/stellar-wallets-kit/types";
import { prepare, submit, transfer } from "@muxpay/sdk/stellar";
import type { Invoice } from "@muxpay/sdk/types";

let initialized = false;

export async function payWithWallet(payment: Pick<Invoice, "address" | "token" | "amount">, rpcUrl: string) {
  if (!initialized) {
    StellarWalletsKit.init({ modules: [new VarialModule()], network: WalletNetworks.TESTNET });
    initialized = true;
  }

  let address: string;
  try {
    ({ address } = await StellarWalletsKit.authModal());
  } catch {
    throw new Error("Wallet connection ended. Connect Varial or copy the address to pay from a compatible testnet wallet.");
  }
  if (!StrKey.isValidEd25519PublicKey(address)) {
    throw new Error("Use a funded testnet account that starts with G.");
  }
  const server = new rpc.Server(rpcUrl, { timeout: 15_000 });
  let transaction: Transaction;
  try {
    transaction = await prepare(server, address, transfer(payment.token, address, payment.address, BigInt(payment.amount)));
  } catch {
    throw new Error("Could not prepare the transfer. Check your testnet balance, or copy the address to pay manually.");
  }

  let signed: Transaction;
  try {
    const { signedTxXdr } = await StellarWalletsKit.signTransaction(transaction.toXDR(), {
      address, networkPassphrase: Networks.TESTNET,
    });
    signed = new Transaction(signedTxXdr, Networks.TESTNET);
  } catch {
    throw new Error("Your wallet did not sign the transfer. Copy the W address and pay from a testnet wallet that supports W addresses.");
  }

  const hash = Array.from(transaction.hash(), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const signedHash = signed.hash();
  if (!transaction.hash().every((byte, index) => byte === signedHash[index])) {
    throw new Error("The signed transaction differs from the requested payment.");
  }
  try {
    const result = await submit(server, signed);
    return result.txHash;
  } catch {
    throw new Error(`Could not confirm transaction ${hash}. Check its status before sending another payment.`);
  }
}
