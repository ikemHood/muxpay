# Embed the checkout

[Back to the README](../README.md)

## Snippet

```html
<script src="https://HOST/embed.js" data-product="prod_..." data-reference="order-1042"></script>
```

The script renders a "Pay with crypto" button where the tag sits. Add `data-label="Buy now"` to change the text. A click opens a full-screen overlay with an iframe at `HOST/embed/:productId`. You can use several tags on one page.

`data-reference` is optional. Put your own order number there, up to 200 characters, and use a new one for each order. It appears next to the payment in the dashboard and as `reference` in the API, where `GET /api/invoices?reference=order-1042` finds it. It is visible in the page and to anyone with the invoice link, so don't put names, emails or other personal details in it.

To open the checkout from your own button, load the script and call:

```js
window.MuxPay.open({ product: "prod_...", reference: "order-1042" });
```

Only the `/embed/*` pages can be framed by another site.

## Events

The iframe posts `{ source: "muxpay", type: "ready" | "paid" | "close", invoiceId? }` to your page. The script checks the message origin and source window, then dispatches `muxpay:paid` on `window`:

```js
window.addEventListener("muxpay:paid", (event) => {
  showThankYou(event.detail.reference, event.detail.invoiceId); // your own function
});
```

**Use this event only to update your interface.** Anything in the browser can be faked. Fulfil orders from your server, using the [API](api.md#invoices). When you check an invoice, confirm that its status is `paid` or `overpaid`, that `vault` is your vault, that `productId` is the product you are shipping, that `reference` is the order you are fulfilling and `amountUsd` is its price, and that you have not already fulfilled that invoice ID.

## Wallets inside an iframe

Some wallet extensions cannot be reached from inside an iframe. The checkout then opens the hosted page `/pay/:id` in a popup, and the overlay picks up the result.

## Checkout rules

Each checkout creates a new dollar invoice from the product's price. It expires after 30 minutes, so a locked XLM rate cannot be held open. A payment that arrives later is not credited: the customer is told not to pay again, and the dashboard shows it as paid late so you can refund it. Archived products cannot be bought. Checkout creation is rate limited.
