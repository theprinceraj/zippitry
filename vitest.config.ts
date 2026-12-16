import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { reactRouter } from "@react-router/dev/vite";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

// reactRouter() starts its typegen and route-config watchers when its config is resolved and
// closes them in buildEnd, which never runs for a project that `--project` filtered out; the open
// watchers then held `vitest run --project node` for the 10 s close timeout. Close them with Vitest.
// Vitest loads this config more than once; the set lives on globalThis so every copy shares it.
declare global {
  var reactRouterClosers: Set<() => Promise<void>> | undefined;
}
declare module "vite" {
  interface UserConfig {
    // Private: set by reactRouter()'s config hook, not in its public types. Recheck this plugin
    // when upgrading @react-router/dev.
    __reactRouterBuildContext?: { close: () => Promise<void> };
  }
}
const reactRouterClosers = (globalThis.reactRouterClosers ??= new Set());
const closeReactRouter: Plugin = {
  name: "close-react-router",
  configResolved(config) {
    const { __reactRouterBuildContext: build } = config;
    if (build) reactRouterClosers.add(build.close);
  },
  configureVitest({ vitest }) {
    vitest.onClose(async () => {
      for (const close of reactRouterClosers) await close();
      reactRouterClosers.clear();
    });
  },
};

export default defineConfig({
  plugins: [closeReactRouter],
  resolve: { tsconfigPaths: true },
  test: {
    projects: [
      {
        extends: true,
        plugins: [
          reactRouter(),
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
                // Connect Cloudflare; its endpoints are mocked in test/storage.test.ts.
                CLOUDFLARE_CLIENT_ID: "test-cf-client",
                // Empty, so one in .dev.vars does not change what the tests expect.
                CLOUDFLARE_CLIENT_SECRET: "",
                STORAGE_KEK: "dGVzdC1zdG9yYWdlLWtlay0wMTIzNDU2Nzg5YWJjZGU=",
                // Signs zp_u in tests (32+ bytes, a test-only value).
                COOKIE_HMAC_KEY: "test-unlock-cookie-hmac-key-0123456789",
                // Sign trial uploads in tests; signing is local, and no test sends to R2's S3 API.
                TRIAL_R2_ACCOUNT_ID: "testaccount",
                TRIAL_R2_ACCESS_KEY_ID: "test-access-key-id",
                TRIAL_R2_SECRET_ACCESS_KEY: "test-secret-access-key",
                // Not Cloudflare's test keys, so hostname and action are checked; siteverify
                // is mocked in test/email-gate.test.ts.
                TURNSTILE_SITE_KEY: "test-turnstile-site-key",
                TURNSTILE_SECRET_KEY: "test-turnstile-secret",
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
