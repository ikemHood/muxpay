/** Longest response or payment header accepted from an endpoint. */
export const MAX_BYTES = 256_000;

export async function request<T>(url: string, options?: RequestInit) {
  if (!["http:", "https:"].includes(new URL(url).protocol)) throw new Error("Use an HTTP or HTTPS URL");
  const response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(60_000) });
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (reader) {
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        bytes += next.value.length;
        if (bytes > MAX_BYTES) throw new Error("Response exceeds the size limit");
        chunks.push(next.value);
      }
    } finally {
      await reader.cancel();
    }
  }
  const json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
  return { response, json };
}
