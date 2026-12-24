import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { merchantTools } from "./merchant";
import { payerTools } from "./payer";

/** One role per process, so an agent never holds merchant and payer keys together. */
export function makeMcp(env: NodeJS.ProcessEnv) {
  const server = new McpServer({ name: "muxpay", version: "0.1.0" });
  if (env.MUXPAY_ROLE === "merchant") merchantTools(server, env);
  else if (env.MUXPAY_ROLE === "payer") payerTools(server, env);
  else throw new Error("Set MUXPAY_ROLE to merchant or payer");
  return server;
}
