import { resolve4, resolve6 } from "node:dns/promises";

/** An address on the public internet, as opposed to loopback, a private network or another reserved range. */
export function isPublicAddress(address: string) {
  if (address.includes(":")) {
    // Only global unicast, 2000::/3. That leaves out loopback, link-local, private and IPv4-mapped addresses.
    const [first, second] = address.split(":").map((group) => Number.parseInt(group || "0", 16));
    if (first < 0x2000 || first > 0x3fff) return false;
    // Teredo and other protocol assignments, documentation, and 6to4, which wraps an IPv4 address.
    return !(first === 0x2001 && (second < 0x200 || second === 0xdb8)) && first !== 0x2002 && first !== 0x3fff;
  }
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || !parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) return false;
  const [a, b, c] = parts;
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
}

export class TargetError extends Error {}

async function addresses(host: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TargetError("Looking up the webhook host took too long")), 5000);
  });
  const found = Promise.allSettled([resolve4(host), resolve6(host)])
    .then((results) => results.flatMap((result) => result.status === "fulfilled" ? result.value : []));
  return Promise.race([found, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Accepts an https address whose host is only on the public internet, and returns it normalised.
 * Checked when a merchant saves it and again before each delivery, because DNS can change.
 */
export async function checkWebhookUrl(value: string) {
  if (value.length > 2000 || !URL.canParse(value)) throw new TargetError("Enter a valid URL");
  const url = new URL(value);
  if (url.protocol !== "https:") throw new TargetError("The webhook URL must use https");
  if (url.username || url.password) throw new TargetError("The webhook URL must not contain a user name or password");
  // The URL parser has already turned forms such as 127.1 or 0x7f000001 into dotted addresses.
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const literal = host.includes(":") || /^[\d.]+$/.test(host);
  if (!literal && (!host.includes(".") || /\.(localhost|local|internal|home\.arpa)$/.test(host))) {
    throw new TargetError("The webhook URL must use a public host name");
  }
  const found = literal ? [host] : await addresses(host);
  if (!found.length) throw new TargetError("The webhook host could not be found");
  if (!found.every(isPublicAddress)) throw new TargetError("The webhook URL must not point to a private or local address");
  return url.href;
}
