import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { reactRouter } from "@react-router/dev/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } }), reactRouter()],
  resolve: { tsconfigPaths: true },
  // Lets test/dev-ui.test.ts read app.css?raw (Vitest blanks CSS by default).
  test: { css: { include: [/app\.css/] } },
});
