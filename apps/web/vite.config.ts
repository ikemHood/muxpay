import { defineConfig, loadEnv } from "vite";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, root, "");
  return {
    server: { proxy: { "/api": `http://127.0.0.1:${process.env.PORT || env.PORT || 8787}` } },
  };
});
