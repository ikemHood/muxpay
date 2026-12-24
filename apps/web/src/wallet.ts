import { Contract, Networks, StrKey, Transaction, rpc, scValToNative } from "@stellar/stellar-sdk";
import type { xdr } from "@stellar/stellar-sdk";
import { StellarWalletsKit } from "@creit.tech/stellar-wallets-kit/sdk";
import { VARIAL_ID, VarialModule } from "@creit.tech/stellar-wallets-kit/modules/varial";
import { Networks as WalletNetworks } from "@creit.tech/stellar-wallets-kit/types";
import { prepare, scAddress, scAmount, simulate, SimulationError, submit, transfer, trustlineFor } from "@muxpay/sdk/stellar";
import type { Invoice } from "@muxpay/sdk/types";

let initialized = false;

function initialize() {
  if (initialized) return;
  StellarWalletsKit.init({ modules: [new VarialModule()], network: WalletNetworks.TESTNET });
  initialized = true;
}

async function connect() {
  initialize();

  let address: string;
  try {
    ({ address } = await StellarWalletsKit.authModal());
  } catch {
    throw new Error("Wallet not connected. Unlock Varial (formerly Freighter), approve the connection and try again.");
  }
  if (!StrKey.isValidEd25519PublicKey(address)) {
    throw new Error("Use a testnet account that starts with G.");
  }
  return address;
}

async function requireTestnet() {
  const network = await StellarWalletsKit.getNetwork().catch(() => undefined);
  if (network && network.networkPassphrase !== Networks.TESTNET) {
    throw new Error("Your wallet is on a different network. Switch it to Testnet, then try again.");
  }
}

/** Connects the merchant's own wallet, for actions only the vault owner can sign. */
async function connectOwner(owner: string) {
  // The wallet picker would open underneath the dashboard's dialogs, so ask the wallet directly.
  initialize();
  StellarWalletsKit.setWallet(VARIAL_ID);
  const { address } = await StellarWalletsKit.fetchAddress().catch(() => {
    throw new Error("Wallet not connected. Unlock Varial (formerly Freighter), approve the connection and try again.");
  });
  if (address !== owner) throw new Error("Connect the same wallet you signed in with.");
  await requireTestnet();
}

/** A wallet extension may not be able to talk to a page inside an iframe. */
export function isWalletReachable() {
  return new VarialModule().isAvailable().catch(() => false);
}

/** Proves wallet ownership with a signed message. It is not a transaction and moves no money. */
export async function signIn(challenge: (address: string) => Promise<{ nonce: string; message: string }>) {
  const address = await connect();
  const { nonce, message } = await challenge(address);
  try {
    const { signedMessage } = await StellarWalletsKit.signMessage(message, { address, networkPassphrase: Networks.TESTNET });
    return { nonce, signature: signedMessage };
  } catch {
    throw new Error("Your wallet did not sign the message. Approve the request to sign in.");
  }
}

const server = (rpcUrl: string) => new rpc.Server(rpcUrl, { timeout: 15_000 });
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

async function build(rpcUrl: string, source: string, operation: xdr.Operation, failure: string) {
  try {
    // Leave time to unlock the wallet and review the transaction.
    return await prepare(server(rpcUrl), source, operation, 300);
  } catch {
    throw new Error(failure);
  }
}

/** Signs exactly the given transaction and submits it. */
async function signAndSubmit(
  rpcUrl: string, address: string, transaction: Transaction, messages: { sign: string; name: string },
) {
  let signed: Transaction;
  try {
    const { signedTxXdr } = await StellarWalletsKit.signTransaction(transaction.toXDR(), {
      address, networkPassphrase: Networks.TESTNET,
    });
    signed = new Transaction(signedTxXdr, Networks.TESTNET);
  } catch {
    throw new Error(messages.sign);
  }

  const hash = hex(transaction.hash());
  if (hex(signed.hash()) !== hash) {
    throw new Error(`The signed transaction differs from the requested ${messages.name}.`);
  }
  try {
    const result = await submit(server(rpcUrl), signed);
    return result.txHash;
  } catch {
    throw new Error(`Could not confirm transaction ${hash}. Check its status before sending another ${messages.name}.`);
  }
}

export async function payWithWallet(payment: Pick<Invoice, "address" | "token" | "amount">, rpcUrl: string) {
  const address = await connect();
  await requireTestnet();
  // An account that never held an issued asset has no balance entry, and the token contract errors.
  const held = await simulate(server(rpcUrl), new Contract(payment.token).call("balance", scAddress(address)))
    .then((value) => scValToNative(value) as bigint, (error) => error instanceof SimulationError ? 0n : undefined);
  if (held !== undefined && held < BigInt(payment.amount)) {
    throw new Error("Your wallet doesn't have enough of this currency. Choose another way to pay, or top up and try again.");
  }
  const transaction = await build(rpcUrl, address, transfer(payment.token, address, payment.address, BigInt(payment.amount)),
    "Could not prepare the transfer. Check your testnet balance, or pay by address instead.");
  return signAndSubmit(rpcUrl, address, transaction, {
    name: "payment",
    sign: "Your wallet did not sign the transfer. Use \"Pay by address instead\" with a testnet wallet that supports W addresses.",
  });
}

/** The vault only lets its owner withdraw, so this is signed by the merchant's own wallet. */
export async function withdrawFromVault(
  { vault, token, amount, owner }: { vault: string; token: string; amount: string; owner: string }, rpcUrl: string,
  onStep?: (step: "trustline" | "withdrawal") => void,
) {
  await connectOwner(owner);
  // A wallet must opt in to an issued asset once before it can receive it.
  const trustline = await trustlineFor(server(rpcUrl), owner, token, 300).catch(() => {
    throw new Error("Could not check whether your wallet can hold this token. Try again.");
  });
  if (trustline) {
    onStep?.("trustline");
    await signAndSubmit(rpcUrl, owner, trustline, {
      name: "approval", sign: "Your wallet did not approve holding this token. Nothing was moved.",
    });
  }
  onStep?.("withdrawal");
  const operation = new Contract(vault).call("withdraw", scAddress(token), scAddress(owner), scAmount(BigInt(amount)));
  const transaction = await build(rpcUrl, owner, operation,
    "Could not prepare the withdrawal. Check the amount, and that your wallet holds a little testnet XLM for the fee.");
  return signAndSubmit(rpcUrl, owner, transaction, {
    name: "withdrawal", sign: "Your wallet did not sign the withdrawal. Nothing was moved.",
  });
}

/** Signs the refund the server prepared. The server recognises it by its hash. */
export async function signRefund(
  { unsignedXdr, txHash, owner }: { unsignedXdr: string; txHash: string; owner: string }, rpcUrl: string,
) {
  await connectOwner(owner);
  const transaction = new Transaction(unsignedXdr, Networks.TESTNET);
  if (hex(transaction.hash()) !== txHash) throw new Error("The prepared refund does not match. Nothing was signed.");
  if (Number(transaction.timeBounds?.maxTime) * 1000 <= Date.now()) {
    throw new Error("This refund request expired. Start the refund again.");
  }
  return signAndSubmit(rpcUrl, owner, transaction, {
    name: "refund",
    sign: "Your wallet did not sign the refund. Nothing was sent. You can try again; each request lasts 5 minutes.",
  });
}
