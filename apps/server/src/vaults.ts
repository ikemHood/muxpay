import { Address, Operation, rpc, scValToNative, Contract } from "@stellar/stellar-sdk";
import type { Keypair } from "@stellar/stellar-sdk";
import {
  contractAddress, prepare, simulate, SimulationError, submit, USDC, vaultArgs, XLM,
} from "@muxpay/sdk/stellar";
import type { Config } from "./config";
import type { Store, VaultJob } from "./db";

const MAX_ATTEMPTS = 5;

/** Runs jobs one after another. Transactions from one Stellar account share its sequence number. */
export function makeLock() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  };
}

/** Deploys merchant vaults with the relayer account, one at a time. Safe to interrupt at any point. */
export function makeVaultWorker(
  server: rpc.Server, store: Store, config: Config, relayer: Keypair, lock: ReturnType<typeof makeLock>,
) {
  const { operator, treasury, vaultDeploy } = config;
  if (!operator || !treasury || !vaultDeploy) throw new Error("Vault creation is not configured");

  async function ownerOf(vault: string) {
    try {
      return scValToNative(await simulate(server, new Contract(vault).call("owner"))) as string;
    } catch (error) {
      if (error instanceof SimulationError && error.message.includes("MissingValue")) return undefined;
      throw error;
    }
  }

  async function create(job: VaultJob) {
    const salt = Buffer.from(job.salt, "hex");
    const vault = contractAddress(relayer.publicKey(), salt);
    const owner = await ownerOf(vault);
    if (owner !== undefined) {
      if (owner !== job.address) return store.vaults.fail(job.id);
      return store.vaults.ready(job.id, vault, job.sinceLedger ?? (await server.getLatestLedger()).sequence);
    }
    if (job.deployTx) {
      const sent = await server.getTransaction(job.deployTx);
      // A successful deployment shows up in the next simulation.
      if (sent.status === rpc.Api.GetTransactionStatus.SUCCESS ||
          (sent.status === rpc.Api.GetTransactionStatus.NOT_FOUND && sent.latestLedgerCloseTime <= job.deployExpires!)) return;
    }
    if (job.attempts >= MAX_ATTEMPTS) return store.vaults.fail(job.id);
    store.vaults.countAttempt(job.id);
    const { sequence } = await server.getLatestLedger();
    await lock(async () => {
      const transaction = await prepare(server, relayer.publicKey(), Operation.createCustomContract({
        address: new Address(relayer.publicKey()), salt, wasmHash: Buffer.from(vaultDeploy!.wasmHash, "hex"),
        constructorArgs: vaultArgs({
          owner: job.address, operator: operator!.publicKey(), guard: treasury!.guard, router: vaultDeploy!.router,
          settlement: treasury!.settlement, tokenKeys: { [XLM]: "XLM", [USDC]: "USDC", ...treasury!.tokenKeys },
        }),
      }));
      transaction.sign(relayer);
      store.vaults.recordDeploy(job.id, Buffer.from(transaction.hash()).toString("hex"),
        Number(transaction.timeBounds?.maxTime), sequence);
      await submit(server, transaction);
      store.vaults.ready(job.id, vault, job.sinceLedger ?? sequence);
    });
  }

  return async function processPending() {
    const job = store.vaults.next();
    if (job) await create(job);
  };
}
