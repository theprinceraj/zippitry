import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { reactRouter } from "@react-router/dev/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      // test/setup.ts applies these to the test D1 before each test file.
      miniflare: { bindings: { TEST_MIGRATIONS: await readD1Migrations("./migrations") } },
    })),
    reactRouter(),
  ],
  resolve: { tsconfigPaths: true },
  test: {
    setupFiles: ["./test/setup.ts"],
    // Lets test/dev-ui.test.ts read app.css?raw (Vitest blanks CSS by default).
    css: { include: [/app\.css/] },
  },
});
