import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { makeMcp } from "./server";

try {
  await makeMcp(process.env).connect(new StdioServerTransport());
} catch {
  console.error("Could not start MuxPay MCP. Check role configuration and credentials.");
  process.exitCode = 1;
}
