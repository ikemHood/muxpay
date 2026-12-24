# Fern & Pine

A one-page fictional coffee shop that takes payments with MuxPay. It has no dependencies.

1. Run MuxPay, sign in at `/dashboard` and add a product.
2. Start the shop with that product's ID:

```sh
MUXPAY_URL=http://localhost:5173 MUXPAY_PRODUCT=prod_your_id node examples/store/server.mjs
```

3. Open http://localhost:4000 and buy a bag.

`MUXPAY_URL` is where MuxPay is served (default `http://localhost:5173`, the development server). `STORE_PORT` changes the shop's port.

The thank-you message listens for `muxpay:paid`. That browser event is only for the interface. Before shipping anything, look the invoice up on your server with `GET /api/invoices/:id` and check `status`, `productId` and `amountUsd`.
