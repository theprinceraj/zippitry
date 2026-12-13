import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

// Same migrations/ folder that deploy.yml applies to staging and production.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
