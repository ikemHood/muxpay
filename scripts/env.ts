import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export const root = fileURLToPath(new URL("..", import.meta.url));
const envPath = resolve(root, ".env");

export function loadEnv() {
  if (existsSync(envPath)) process.loadEnvFile(envPath);
  if (process.env.NETWORK && process.env.NETWORK !== "testnet") throw new Error("NETWORK must be testnet");
}

export function saveEnv(values: Record<string, string>) {
  const original = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  const retained = original.trimEnd().split("\n").filter((line) => {
    const match = /^\s*(?:export\s+)?([A-Z_]+)\s*=/.exec(line);
    return !match || !Object.hasOwn(values, match[1]);
  }).join("\n").trimEnd();
  const updates = Object.entries(values).map(([key, value]) => `${key}=${value}`).join("\n");
  const temp = resolve(root, `.env.${process.pid}.tmp`);
  writeFileSync(temp, [retained, updates].filter(Boolean).join("\n") + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temp, envPath);
}
