import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { serve } from "@hono/node-server";
import { loadEnv, root } from "../../../scripts/env";
import { readConfig } from "./config";
import { servePages } from "./pages";
import { createService } from "./service";
import { sendPinned } from "./webhook-send";

loadEnv();
const config = readConfig(process.env);
const database = new DatabaseSync(config.dbPath === ":memory:" ? config.dbPath : resolve(root, config.dbPath));
database.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
const { app, jobs } = createService(config, database, sendPinned);

if (process.env.NODE_ENV === "production") {
  const dist = resolve(root, "apps/web/dist");
  if (!existsSync(resolve(dist, "index.html"))) throw new Error("Run npm run build before starting production");
  servePages(app, dist);
}

for (const { label, delay, work } of jobs) {
  const tick = (): Promise<unknown> =>
    work().catch((error) => console.error(label, error)).finally(() => setTimeout(tick, delay));
  void tick();
}

serve({ fetch: app.fetch, port: config.port, hostname: process.env.HOST || "127.0.0.1" }, (info) => {
  console.log(`MuxPay listening on http://${info.address}:${info.port}`);
});
