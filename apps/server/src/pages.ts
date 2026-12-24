import { resolve } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Hono } from "hono";
import type { AppEnv } from "./auth";

/** Serves the built web app. Every page is the same single-page app. */
export function servePages(app: Hono<AppEnv>, dist: string) {
  app.get("/assets/*", serveStatic({ root: dist }));
  for (const file of ["/logo.svg", "/embed.js"]) app.get(file, serveStatic({ path: resolve(dist, `.${file}`) }));
  for (const page of ["/", "/dashboard", "/dashboard/*", "/pay/:id", "/embed/:productId"]) {
    app.get(page, serveStatic({ path: resolve(dist, "index.html") }));
  }
}
