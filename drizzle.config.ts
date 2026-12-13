import { defineConfig } from "drizzle-kit";

// Writes SQL to migrations/, the folder `wrangler d1 migrations apply` reads (and deploy.yml checks).
export default defineConfig({
  dialect: "sqlite",
  schema: "./app/server/db/schema.ts",
  out: "./migrations",
});
