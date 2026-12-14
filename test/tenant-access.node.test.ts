// Tenant-owned tables are reached only through app/server/repo/** (SPEC §4). oxlint's custom
// JS rules are alpha (#2), so this test scans source imports instead of a lint rule.
import { getTableColumns, is } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";

import * as schema from "~/server/db/schema";

import { findTenantAccess } from "./tenant-access";

// Derived, so a new table with a `tenantId` column is covered without editing this test.
const tenantTables = new Set(
  Object.entries(schema)
    .filter(
      ([name, value]) =>
        is(value, SQLiteTable) && (name === "tenants" || "tenantId" in getTableColumns(value)),
    )
    .map(([name]) => name),
);

const sources = import.meta.glob<string>(["/app/**/*.{ts,tsx}", "/workers/**/*.{ts,tsx}"], {
  query: "?raw",
  import: "default",
  eager: true,
});
// Read as text through the glob too: oxlint's import/default rule can't see a `?raw` default export.
const fixture = Object.values(
  import.meta.glob<string>("./fixtures/tenant-access-violation.ts", {
    query: "?raw",
    import: "default",
    eager: true,
  }),
)[0];
if (typeof fixture !== "string") throw new Error("fixtures/tenant-access-violation.ts not found");

const check = (code: string) => findTenantAccess("app/routes/x.ts", code, tenantTables);

describe("tenant table access", () => {
  it("finds the tenant-owned tables in the schema", () => {
    expect(tenantTables).toContain("tenants");
    expect(tenantTables).toContain("resources");
    expect(tenantTables).not.toContain("users");
  });

  it("scans the app and worker sources", () => {
    const paths = Object.keys(sources);
    expect(paths).toContain("/app/server/repo/tenants.ts");
    expect(paths.some((p) => p.startsWith("/workers/"))).toBe(true);
  });

  it("allows tenant tables only inside app/server/repo/** and app/server/db/**", () => {
    const violations = Object.entries(sources).flatMap(([path, code]) =>
      findTenantAccess(path.slice(1), code, tenantTables),
    );
    expect(violations).toEqual([]);
  });

  it("reports every bypass in the fixture", () => {
    expect(findTenantAccess("app/routes/fixture.ts", fixture, tenantTables)).toEqual([
      "app/routes/fixture.ts:4 imports the whole schema",
      "app/routes/fixture.ts:5 imports tenant table `tenants`",
      "app/routes/fixture.ts:8 queries tenant table `tenants` via db.query",
      "app/routes/fixture.ts:9 imports the schema dynamically",
    ]);
  });

  it("resolves relative imports of the schema", () => {
    const code = 'import { tenants } from "../server/db/schema";';
    expect(findTenantAccess("app/routes/x.ts", code, tenantTables)).toEqual([
      "app/routes/x.ts:1 imports tenant table `tenants`",
    ]);
  });

  it("reports re-exports and bracket access", () => {
    expect(check('export * from "~/server/db/schema";')).toEqual([
      "app/routes/x.ts:1 re-exports the whole schema",
    ]);
    expect(check('export { tenants } from "~/server/db/schema";')).toEqual([
      "app/routes/x.ts:1 re-exports tenant table `tenants`",
    ]);
    expect(check('db.query["tenants"].findMany();')).toEqual([
      "app/routes/x.ts:1 queries tenant table `tenants` via db.query",
    ]);
    expect(check("import(`~/server/db/schema`);")).toEqual([
      "app/routes/x.ts:1 imports the schema dynamically",
    ]);
  });

  it("allows type-only imports, which cannot reach the table", () => {
    expect(check('import type { tenants } from "~/server/db/schema";')).toEqual([]);
    expect(check('import { type tenants } from "~/server/db/schema";')).toEqual([]);
    expect(check('export type { tenants } from "~/server/db/schema";')).toEqual([]);
  });

  it("ignores non-tenant tables and allowed folders", () => {
    expect(
      findTenantAccess(
        "app/routes/x.ts",
        'import { users } from "~/server/db/schema";',
        tenantTables,
      ),
    ).toEqual([]);
    expect(findTenantAccess("app/server/repo/fixture.ts", fixture, tenantTables)).toEqual([]);
  });
});
