import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { loadEnv, root } from "./env";
import { runAgentDemo } from "./demo-agent";
import { Keypair } from "@stellar/stellar-sdk";
import { repriceDemoPool } from "./pool";
import { testnet } from "./testnet";
import { runE2E, startWebhookReceiver, waitFor } from "./e2e";

loadEnv();
const agentOnly = process.argv.includes("--agent-only");
const crossChainOnly = process.argv.includes("--cross-chain-only");
const merchantOnly = process.argv.includes("--merchant-only");
const partial = agentOnly || crossChainOnly || merchantOnly;
const reservation = createServer().listen(0, "127.0.0.1");
await once(reservation, "listening");
const address = reservation.address();
if (!address || typeof address === "string") throw new Error("Could not reserve a demo port");
const port = address.port;
await new Promise<void>((done, fail) => reservation.close((error) => error ? fail(error) : done()));

const secret = randomBytes(32).toString("hex");
const apiKey = randomBytes(32).toString("hex");
const receiver = await startWebhookReceiver(secret);
const server = spawn(process.execPath, ["--experimental-sqlite", "--import", "tsx", resolve(root, "apps/server/src/main.ts")], {
  cwd: root,
  stdio: "inherit",
  env: {
    ...process.env, NODE_ENV: partial ? "development" : "production", DB_PATH: ":memory:", HOST: "127.0.0.1", PORT: String(port),
    WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: secret, API_KEY: apiKey,
  },
});
const stop = () => {
  receiver.close();
  server.kill();
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try {
  const baseUrl = `http://127.0.0.1:${port}`;
  await waitFor("demo server", async () => {
    if (server.exitCode !== null || server.signalCode) throw new Error("Demo server exited");
    return await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1000) })
      .then((response) => response.ok || undefined, () => undefined);
  }, 15_000);
  if (!partial) {
    const checkout = await fetch(`${baseUrl}/pay/1`);
    if (!checkout.ok || !(await checkout.text()).includes('<div id="root">')) {
      throw new Error("Production checkout did not serve the web app");
    }
  }
  if (crossChainOnly) await (await import("./crosschain")).runCrossChainDemo(baseUrl, apiKey);
  else if (merchantOnly) await (await import("./merchant")).runMerchantDemo(baseUrl);
  else await runAgentDemo(baseUrl, receiver.events, apiKey);
  if (!partial) {
    const { OPERATOR_SECRET, DEMO_PAIR_ID: pair, SETTLEMENT_TOKEN: settlement, PRICE_GUARD_ID: guard } = process.env;
    if (!OPERATOR_SECRET || !pair || !settlement || !guard) throw new Error("Run setup before the demo");
    await repriceDemoPool(testnet(), Keypair.fromSecret(OPERATOR_SECRET), { pair, settlement, guard });
    await runE2E(baseUrl, receiver.events, apiKey);
  }
} finally {
  stop();
}
