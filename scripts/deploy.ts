import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Address, Asset, Contract, Keypair, Networks, Operation, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  XLM, USDC, scAddress, scAmount, scPath, scSymbol, scU32, simulate, SimulationError, vaultArgs,
} from "@muxpay/sdk/stellar";
import { CHAINLINK, FACTORY, REDSTONE, REFLECTOR, SOROSWAP } from "@muxpay/sdk/network";
import { loadEnv, root, saveEnv } from "./env";
import { fund, signedOperation, testnet } from "./testnet";

loadEnv();
const cli = process.env.STELLAR_CLI || "stellar";
const version = execFileSync(cli, ["--version"], { encoding: "utf8" });
const match = /^stellar (\d+)\.(\d+)\.(\d+)/.exec(version);
if (!match || Number(match[1]) < 30 || (match[1] === "30" && match[2] === "0" && match[3] === "0")) {
  throw new Error("Set STELLAR_CLI to Stellar CLI v30.0.1 or newer");
}
for (const name of ["price-guard", "vault", "agent-wallet", "refund-swap"]) {
  execFileSync(cli, ["contract", "build"], { cwd: resolve(root, "contracts", name), stdio: "inherit" });
}

const server = testnet();
const key = process.env.OPERATOR_SECRET ? Keypair.fromSecret(process.env.OPERATOR_SECRET) : Keypair.random();
const apiKey = process.env.API_KEY || randomBytes(32).toString("hex");
saveEnv({ NETWORK: "testnet", OPERATOR_SECRET: key.secret(), API_KEY: apiKey });
await server.getAccount(key.publicKey()).catch(() => fund(server, key));

const owner = new Address(key.publicKey());
const write = (operation: xdr.Operation) => signedOperation(server, key, operation);
const read = (operation: xdr.Operation) => simulate(server, operation, key.publicKey());

/** `keep` reuses a readable contract even when the code changed, saving only the new code's hash. */
async function deploy(name: string, idVar: string, hashVar: string, constructorArgs = [owner.toScVal()], keep = false) {
  const wasm = readFileSync(resolve(root, process.env.CARGO_TARGET_DIR || "target",
    `wasm32v1-none/release/${name}.wasm`));
  const wasmHash = createHash("sha256").update(wasm).digest();
  const hash = wasmHash.toString("hex");
  const existing = process.env[idVar];
  const probe: [string, ...xdr.ScVal[]] = name === "price_guard" ? ["feed", scSymbol("XLM")] : [name === "refund_swap" ? "router" : "owner"];
  if (existing && (keep || process.env[hashVar] === hash) &&
      await read(new Contract(existing).call(...probe))
        .then(() => true, (error) => {
          if (error instanceof SimulationError && error.message.includes("MissingValue")) return false;
          throw error;
        })) {
    if (process.env[hashVar] !== hash) {
      await write(Operation.uploadContractWasm({ wasm }));
      saveEnv({ [hashVar]: hash });
    }
    console.log(JSON.stringify({ [idVar]: existing, reused: true }));
    return new Contract(existing);
  }
  await write(Operation.uploadContractWasm({ wasm }));
  const deployed = await write(Operation.createCustomContract({
    address: owner, salt: randomBytes(32), wasmHash, constructorArgs,
  }));
  if (!deployed.returnValue) throw new Error(`${name} deployment returned no address`);
  const id = Address.fromScVal(deployed.returnValue).toString();
  saveEnv({ [idVar]: id, [hashVar]: hash });
  console.log(JSON.stringify({ [idVar]: id, deployTx: deployed.txHash }));
  return new Contract(id);
}

const guard = await deploy("price_guard", "PRICE_GUARD_ID", "PRICE_GUARD_WASM_HASH");
const none = xdr.ScVal.scvVec([scSymbol("Disabled")]);
const enabled = (...fields: xdr.ScVal[]) => xdr.ScVal.scvVec([scSymbol("Enabled"), ...fields]);
const u64 = (value: number) => nativeToScVal(BigInt(value), { type: "u64" });
const xlmDataId = Buffer.from("017be2f55a000332000000000000000000000000000000000000000000000000", "hex");
for (const asset of ["XLM", "USDC"]) {
  const config = xdr.ScVal.scvMap(Object.entries({
    chainlink: asset === "XLM"
      ? enabled(scAddress(CHAINLINK), xdr.ScVal.scvBytes(xlmDataId), u64(86_400)) : none,
    max_spread_bps: scU32(150),
    // Never let a single oracle decide a price. RedStone's 24 h max age covers its testnet heartbeat.
    min_sources: scU32(2),
    redstone: enabled(scAddress(REDSTONE), nativeToScVal(asset, { type: "string" }), u64(86_400)),
    reflector: enabled(scAddress(REFLECTOR), scSymbol(asset), u64(900)),
  }).map(([name, val]) => new xdr.ScMapEntry({ key: scSymbol(name), val })));
  const current = await read(guard.call("feed", scSymbol(asset)));
  if (current.toXDR("base64") !== config.toXDR("base64")) {
    await write(guard.call("set_feed", scSymbol(asset), config));
  }
  console.log(`${asset} guard: ${JSON.stringify(scValToNative(await read(guard.call("price", scSymbol(asset)))), (_, value) =>
    typeof value === "bigint" ? value.toString() : value)}`);
}

const asset = new Asset("mUSDC", key.publicKey());
const settlement = asset.contractId(Networks.TESTNET);
try {
  await read(new Contract(settlement).call("decimals"));
} catch (error) {
  if (!(error instanceof SimulationError) || !error.message.includes("MissingValue")) throw error;
  const wrapped = await write(Operation.createStellarAssetContract({ asset }));
  console.log(JSON.stringify({ settlement, wrapTx: wrapped.txHash }));
}
saveEnv({
  SETTLEMENT_TOKEN: settlement, SOROSWAP_ROUTER_ID: SOROSWAP, SOROSWAP_FACTORY_ID: FACTORY,
  REFLECTOR_ID: REFLECTOR, REDSTONE_ID: REDSTONE, CHAINLINK_ID: CHAINLINK,
});

const router = new Contract(SOROSWAP);
const factory = new Contract(FACTORY);
const pairArgs = [scAddress(XLM), scAddress(settlement)];
let pair: string | undefined;
try {
  pair = Address.fromScVal(await read(factory.call("get_pair", ...pairArgs))).toString();
} catch (error) {
  if (!(error instanceof SimulationError) || !/Error\(Contract, #\d+\)/.test(error.message)) throw error;
}
if (!pair || !(scValToNative(await read(new Contract(pair).call("get_reserves"))) as bigint[]).every((reserve) => reserve > 0n)) {
  const xlm = 4_000n * 10_000_000n;
  const stable = scValToNative(await read(guard.call("quote", scSymbol("XLM"), scSymbol("USDC"),
    scAmount(xlm), scU32(7), scU32(7)))) as bigint;
  const deadline = u64(Math.floor(Date.now() / 1000) + 300);
  const liquidity = await write(router.call("add_liquidity", ...pairArgs, scAmount(xlm), scAmount(stable),
    scAmount(xlm), scAmount(stable), owner.toScVal(), deadline));
  console.log(JSON.stringify({ liquidityTx: liquidity.txHash, xlm: xlm.toString(), stable: stable.toString() }));
  pair = Address.fromScVal(await read(factory.call("get_pair", ...pairArgs))).toString();
}
saveEnv({ DEMO_PAIR_ID: pair });
console.log(JSON.stringify({ pair, settlement }));

// VAULT_WASM_HASH is the code merchants get. The built-in vault stays where it is, so its database keeps working.
const vault = await deploy("vault", "VAULT_ID", "VAULT_WASM_HASH", vaultArgs({
  owner: key.publicKey(), operator: key.publicKey(), guard: guard.contractId(), router: SOROSWAP, settlement,
  tokenKeys: { [XLM]: "XLM", [USDC]: "USDC" },
}), true);
if ((await read(vault.call("operator"))).toXDR("base64") !== owner.toScVal().toXDR("base64")) {
  const operator = await write(vault.call("set_operator", owner.toScVal()));
  console.log(JSON.stringify({ operatorTx: operator.txHash }));
}
for (const [fn, args] of [
  ["set_price_guard", [scAddress(guard.contractId())]],
  ["set_router", [scAddress(SOROSWAP)]],
  ["set_settlement", [scAddress(settlement), scSymbol("USDC")]],
  ["set_token_key", [scAddress(XLM), scSymbol("XLM")]],
  ["set_token_key", [scAddress(USDC), scSymbol("USDC")]],
] as const) {
  await write(vault.call(fn, ...args));
}
const preview = scValToNative(await read(vault.call("guard_check", scAddress(XLM),
  scAmount(10_000_000n), scPath([XLM, settlement]))));
console.log(`Demo pool preview: ${JSON.stringify(preview, (_, value) => typeof value === "bigint" ? value.toString() : value)}`);

await deploy("refund_swap", "REFUND_SWAP_ID", "REFUND_SWAP_WASM_HASH", [scAddress(SOROSWAP)]);

const agent = process.env.AGENT_SECRET ? Keypair.fromSecret(process.env.AGENT_SECRET) : Keypair.random();
const facilitator = process.env.FACILITATOR_SECRET
  ? Keypair.fromSecret(process.env.FACILITATOR_SECRET) : Keypair.random();
const relayer = process.env.RELAYER_SECRET ? Keypair.fromSecret(process.env.RELAYER_SECRET) : Keypair.random();
if (new Set([key, agent, facilitator, relayer].map((signer) => signer.publicKey())).size !== 4) {
  throw new Error("Operator, agent, facilitator and relayer must use separate keys");
}
saveEnv({ AGENT_SECRET: agent.secret(), FACILITATOR_SECRET: facilitator.secret(), RELAYER_SECRET: relayer.secret() });
const funding = Promise.all([facilitator, relayer].map((signer) =>
  server.getAccount(signer.publicKey()).then(() => undefined, () => fund(server, signer))));
const agentBytes = xdr.ScVal.scvBytes(agent.rawPublicKey());
const wallet = await deploy("agent_wallet", "AGENT_WALLET_ID", "AGENT_WALLET_WASM_HASH",
  [owner.toScVal(), agentBytes]);
if ((await read(wallet.call("agent"))).toXDR("base64") !== agentBytes.toXDR("base64")) {
  await write(wallet.call("set_agent", agentBytes));
}
const token = new Contract(XLM);
const balance = scValToNative(await read(token.call("balance", scAddress(wallet.contractId())))) as bigint;
if (balance < 100_000_000n) {
  const fundingTx = await write(token.call("transfer", owner.toScVal(), scAddress(wallet.contractId()),
    scAmount(1_000_000_000n - balance)));
  console.log(JSON.stringify({ walletFundingTx: fundingTx.txHash }));
}
if ((await read(wallet.call("budget", scAddress(XLM)))).type === "scvVoid") {
  await write(wallet.call("set_budget", scAddress(XLM), scAmount(200_000_000n), u64(86_400)));
}
if (!scValToNative(await read(wallet.call("is_allowed", scAddress(vault.contractId()))))) {
  await write(wallet.call("allow_merchant", scAddress(vault.contractId())));
}
await funding;
console.log(JSON.stringify({ facilitator: facilitator.publicKey(), relayer: relayer.publicKey() }));
