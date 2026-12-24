# Embed the checkout

[Back to the README](../README.md)

## Snippet

```html
<script src="https://HOST/embed.js" data-product="prod_..."></script>
```

The script renders a "Pay with crypto" button where the tag sits. Add `data-label="Buy now"` to change the text. A click opens a full-screen overlay with an iframe at `HOST/embed/:productId`. You can use several tags on one page.

To open the checkout from your own button, load the script and call:

```js
window.MuxPay.open({ product: "prod_..." });
```

Only the `/embed/*` pages can be framed by another site.

## Events

The iframe posts `{ source: "muxpay", type: "ready" | "paid" | "close", invoiceId? }` to your page. The script checks the message origin and source window, then dispatches `muxpay:paid` on `window`:

```js
window.addEventListener("muxpay:paid", (event) => {
  showThankYou(event.detail.invoiceId); // your own function
});
```

**Use this event only to update your interface.** Anything in the browser can be faked. Fulfil orders from your server, using the [API](api.md#invoices). When you check an invoice, confirm that its status is `paid` or `overpaid`, that `vault` is your vault, that `productId` is the product you are shipping, and that you have not already fulfilled that invoice ID.

## Wallets inside an iframe

Some wallet extensions cannot be reached from inside an iframe. The checkout then opens the hosted page `/pay/:id` in a popup, and the overlay picks up the result.

## Checkout rules

Each checkout creates a new dollar invoice from the product's price. It expires after 30 minutes, so a locked XLM rate cannot be held open. Archived products cannot be bought. Checkout creation is rate limited.
