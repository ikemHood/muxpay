# MuxPay development

- Use npm workspaces and Node 22.12 or newer.
- Install Rust's `wasm32v1-none` target. Set `STELLAR_CLI` to Stellar CLI 30.0.1 or newer, then run `npm run setup` to deploy to Stellar testnet.
- Run `npm test` for all tests, or `npm run test:ts` and `npm run test:rust` separately.
- Run `npm run typecheck` for TypeScript and `npm run build` for the web bundle.
- Run `npm run dev` for the dashboard and API. Run `npm run demo` after setup to verify payments, refunds, conversion, and the agent flow on testnet. `npm run demo:agent` runs only the agent flow.
- Keep local credentials in the gitignored `.env` file.
