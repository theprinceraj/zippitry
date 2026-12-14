import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { reactRouter } from "@react-router/dev/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [reactRouter()],
  resolve: { tsconfigPaths: true },
  test: {
    projects: [
      {
        extends: true,
        plugins: [
          cloudflareTest(async () => ({
            wrangler: { configPath: "./wrangler.jsonc" },
            // test/setup.ts applies these to the test D1 before each test file.
            // Google and X sign-in are on in tests; their endpoints are mocked in
            // test/google.test.ts and test/x.test.ts.
            miniflare: {
              bindings: {
                TEST_MIGRATIONS: await readD1Migrations("./migrations"),
                GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
                GOOGLE_CLIENT_SECRET: "test-client-secret",
                X_CLIENT_ID: "test-x-client",
                X_CLIENT_SECRET: "test-x-secret",
              },
            },
          })),
        ],
        test: {
          name: "workers",
          // Tests live under test/.
          include: ["test/**/*.test.{ts,tsx}"],
          exclude: ["test/**/*.node.test.{ts,tsx}"],
          setupFiles: ["./test/setup.ts"],
          // Lets test/dev-ui.test.ts read app.css?raw (Vitest blanks CSS by default).
          css: { include: [/app\.css/] },
        },
      },
      {
        // Static checks over the source tree; workerd cannot load the TypeScript parser.
        extends: true,
        test: { name: "node", include: ["test/**/*.node.test.ts"], environment: "node" },
      },
    ],
  },
});
