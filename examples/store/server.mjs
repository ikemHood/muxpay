// A one-page shop that takes payments with MuxPay. No dependencies.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";

const muxpay = new URL(process.env.MUXPAY_URL || "http://localhost:5173").origin;
const product = process.env.MUXPAY_PRODUCT || "";
const port = Number(process.env.STORE_PORT || 4000);
if (product && !/^[\w-]+$/.test(product)) throw new Error("MUXPAY_PRODUCT must be a product ID such as prod_abc123");

const button = product
  ? `<script src="${muxpay}/embed.js" data-product="${product}" data-label="Buy with crypto"></script>`
  : `<p class="setup">Set <code>MUXPAY_PRODUCT</code> and restart the shop to show the payment button.</p>`;
const page = (await readFile(new URL("index.html", import.meta.url), "utf8")).replace("<!-- muxpay -->", () => button);

createServer((request, response) => {
  if (request.url?.split("?")[0] !== "/") return response.writeHead(404).end("Not found");
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(page);
}).listen(port, "127.0.0.1", () => console.log(`Fern & Pine is open at http://localhost:${port}`));
