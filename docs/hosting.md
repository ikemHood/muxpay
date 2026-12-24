# Host it on Vercel and Cloudflare

[Back to the README](../README.md)

The live site serves the web app from Vercel. Vercel passes `/api` to the server, which runs in one Cloudflare Durable Object with SQLite storage. An alarm runs the background jobs every three seconds. [`worker.ts`](../apps/server/src/worker.ts) is the Cloudflare host and [`main.ts`](../apps/server/src/main.ts) is the Node one. Both run the same [`service.ts`](../apps/server/src/service.ts).

1. Run `npm run setup` to deploy your own contracts. Do not run two servers with the same keys.
2. Copy the values the server needs from `.env` to `apps/server/.dev.vars`, which is ignored by Git. [Configuration](api.md#configuration) lists them. Add:

   ```sh
   PUBLIC_URL=https://your-site.vercel.app
   TRUST_PROXY=true
   CLIENT_IP_HEADER=x-vercel-forwarded-for
   DEMO_PAIR_ID=...        # from .env
   DEMO_POOL_UPKEEP=true
   ```

3. Deploy the server:

   ```sh
   cd apps/server
   npx wrangler deploy --secrets-file .dev.vars
   ```

4. Put the server's address in [`vercel.json`](../vercel.json), then run `npx vercel deploy --prod` from the repository root.

An existing Durable Object can keep running the old code for up to five minutes after a deploy.

The server's own address is public too. A request sent there directly can forge `CLIENT_IP_HEADER`, so only the limit shared by all clients holds against it. For new vaults that is 100 an hour, next to 5 an hour per client.
