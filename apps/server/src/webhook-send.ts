import { lookup } from "node:dns";
import { request } from "node:https";
import type { LookupFunction } from "node:net";
import { isPublicAddress } from "./webhook-target";
import type { Send } from "./watcher";

/** Resolves a host for a connection, and refuses it if any of its addresses is not public. */
export const publicLookup: LookupFunction = (host, options, callback) => {
  lookup(host, { all: true }, (error, found) => {
    const refused = error ?? (found.length && found.every(({ address }) => isPublicAddress(address))
      ? null : new Error("The webhook host resolves to a private or local address"));
    if (refused) return callback(refused, "");
    if (options.all) callback(null, found);
    else callback(null, found[0].address, found[0].family);
  });
};

/**
 * Node only. The addresses that were checked are the ones connected to, so a host cannot pass the check
 * and then point somewhere private. Redirects are not followed. Not for IP literals, which skip the lookup.
 */
export const sendPinned: Send = (url, body, headers) => new Promise((resolve, reject) => {
  request(url, {
    method: "POST", headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
    agent: false, lookup: publicLookup, signal: AbortSignal.timeout(5000),
  }, (response) => {
    response.destroy();
    const status = response.statusCode ?? 0;
    if (status >= 200 && status < 300) resolve();
    else reject(new Error(`HTTP ${status}`));
  }).on("error", reject).end(body);
});
