// Tenant-owned tables are reached only through app/server/repo/** (SPEC §4). oxlint's custom
// JS rules are alpha (#2), so this test scans source imports instead of a lint rule.
import { getTableColumns, getTableName, is } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";

import * as schema from "~/server/db/schema";

import { findIgnoredScopes, findTenantAccess } from "./tenant-access";

// Derived, so a new table with a `tenantId` column is covered without editing this test. Holds
// both the export name (for imports) and the SQL name (for raw SQL).
const tenantTables = new Set(
  Object.entries(schema).flatMap(([name, value]) =>
    is(value, SQLiteTable) && (name === "tenants" || "tenantId" in getTableColumns(value))
      ? [name, getTableName(value)]
      : [],
  ),
);

const sources = import.meta.glob<string>(
  ["/app/**/*.{ts,tsx,mts,js,jsx,mjs}", "/workers/**/*.{ts,tsx,mts,js,jsx,mjs}"],
  { query: "?raw", import: "default", eager: true },
);
// Read as text through the glob too: oxlint's import/default rule can't see a `?raw` default export.
const fixtures = import.meta.glob<string>("./fixtures/tenant-access-*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
});
const fixture = fixtures["./fixtures/tenant-access-violation.ts"];
const barrel = fixtures["./fixtures/tenant-access-barrel.ts"];
if (typeof fixture !== "string" || typeof barrel !== "string")
  throw new Error("test/fixtures/tenant-access-*.ts not found");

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

  it("has no repo function that takes a scope and ignores it", () => {
    const ignored = Object.entries(sources).flatMap(([path, code]) =>
      findIgnoredScopes(path.slice(1), code),
    );
    expect(ignored).toEqual([]);
    const code = [
      "export const a = (_scope: PlatformScope, db: Db) => db.select();",
      "export async function b(scope: TenantScope | HandleScope, db: Db) { return db; }",
      "export const c = (scope: TenantScope, db: Db) => rows.select(scope, db);",
      "export function d(scope: PlatformScope) { assertPlatform(scope); }",
    ].join("\n");
    expect(findIgnoredScopes("app/server/repo/x.ts", code)).toEqual([
      "app/server/repo/x.ts:1 ignores its scope",
      "app/server/repo/x.ts:2 ignores its scope",
    ]);
  });

  it("reports every bypass in the fixture", () => {
    expect(findTenantAccess("app/routes/fixture.ts", fixture, tenantTables)).toEqual([
      "app/routes/fixture.ts:6 imports the whole schema",
      "app/routes/fixture.ts:7 imports tenant table `tenants`",
      "app/routes/fixture.ts:10 queries tenant table `tenants` via db.query",
      "app/routes/fixture.ts:11 imports the schema dynamically",
      "app/routes/fixture.ts:13 runs raw SQL on tenant table `tenants`",
      "app/routes/fixture.ts:14 runs raw SQL on tenant table `resources`",
      "app/routes/fixture.ts:16 runs raw SQL on tenant table `tenants`",
      "app/routes/fixture.ts:17 runs raw SQL on tenant table `resources`",
      "app/routes/fixture.ts:19 queries tenant table `tenants` via db.query",
      "app/routes/fixture.ts:24 queries tenant table `resources` via db.query",
      "app/routes/fixture.ts:26 reads the schema via `._.fullSchema`",
      "app/routes/fixture.ts:27 reads the schema via `._.schema`",
      "app/routes/fixture.ts:29 runs raw SQL on tenant table `tenants`",
      "app/routes/fixture.ts:30 runs raw SQL on tenant table `resources`",
      "app/routes/fixture.ts:31 runs raw SQL on tenant table `tenants`",
      "app/routes/fixture.ts:32 runs raw SQL on tenant table `tenants`",
      "app/routes/fixture.ts:33 runs raw SQL on tenant table `resources`",
      "app/routes/fixture.ts:36 queries tenant table `resources` via db.query",
    ]);
  });

  it("reports re-exports of tenant tables from the repo folders", () => {
    for (const path of ["app/server/repo/barrel.ts", "app/server/db/barrel.ts"]) {
      expect(findTenantAccess(path, barrel, tenantTables)).toEqual([
        `${path}:7 re-exports the whole schema`,
        `${path}:8 re-exports tenant table \`resources\``,
        `${path}:9 re-exports the whole schema`,
        `${path}:9 re-exports tenant table \`tenants\``,
        `${path}:10 re-exports tenant table \`tenants\``,
      ]);
    }
    expect(findTenantAccess("app/server/db/schema.ts", barrel, tenantTables)).toEqual([]);
  });

  it("reads raw SQL built by concatenation", () => {
    expect(check('d1.exec("DELETE FROM " + "resources");')).toEqual([
      "app/routes/x.ts:1 runs raw SQL on tenant table `resources`",
    ]);
  });

  it("follows aliases of drizzle-orm's sql tag", () => {
    expect(
      check(
        'import { sql as s } from "drizzle-orm";\ns`DELETE FROM tenants`;\ns.raw("DELETE FROM tenants");',
      ),
    ).toEqual([
      "app/routes/x.ts:2 runs raw SQL on tenant table `tenants`",
      "app/routes/x.ts:3 runs raw SQL on tenant table `tenants`",
    ]);
    expect(check('import * as d from "drizzle-orm";\nd.sql`DELETE FROM resources`;')).toEqual([
      "app/routes/x.ts:2 runs raw SQL on tenant table `resources`",
    ]);
  });

  it("reports raw SQL once when one call wraps another", () => {
    expect(check('Promise.all([d1.prepare("SELECT * FROM tenants")]);')).toEqual([
      "app/routes/x.ts:1 runs raw SQL on tenant table `tenants`",
    ]);
  });

  it("ignores raw SQL that names no tenant table", () => {
    expect(check('const Q = "SELECT * FROM users"; d1.prepare(Q);')).toEqual([]);
    expect(check('form.get("resources"); map.values();')).toEqual([]);
    expect(check('d1.prepare("SELECT * FROM users WHERE id = ?");')).toEqual([]);
    expect(check('d1.prepare("SELECT * FROM tenants_archive");')).toEqual([]);
    expect(check('/resources/.exec("tenants and resources");')).toEqual([]);
    expect(check("sql`${tenantId} in (select 1)`;")).toEqual([]);
  });

  it("follows db.query aliases from destructuring", () => {
    expect(check("const { query: q } = db; q.tenants.findMany();")).toEqual([
      "app/routes/x.ts:1 queries tenant table `tenants` via db.query",
    ]);
    expect(check('const { "resources": r } = db.query;')).toEqual([
      "app/routes/x.ts:1 queries tenant table `resources` via db.query",
    ]);
    expect(check("(db as Db).query!.tenants; (db.query as Q)['resources'];")).toEqual([
      "app/routes/x.ts:1 queries tenant table `tenants` via db.query",
      "app/routes/x.ts:1 queries tenant table `resources` via db.query",
    ]);
  });

  it("resolves relative imports of the schema", () => {
    const code = 'import { tenants } from "../server/db/schema";';
    expect(findTenantAccess("app/routes/x.ts", code, tenantTables)).toEqual([
      "app/routes/x.ts:1 imports tenant table `tenants`",
    ]);
  });

  it("resolves root-absolute specifiers and .js/.mjs paths", () => {
    expect(check('import { tenants } from "/app/server/db/schema";')).toEqual([
      "app/routes/x.ts:1 imports tenant table `tenants`",
    ]);
    expect(check('import { tenants } from "../server/db/schema.js";')).toEqual([
      "app/routes/x.ts:1 imports tenant table `tenants`",
    ]);
    for (const path of ["app/routes/x.mjs", "app/routes/x.jsx", "app/routes/x.mts"]) {
      expect(
        findTenantAccess(path, 'import { resources } from "~/server/db/schema.mjs";', tenantTables),
      ).toEqual([`${path}:1 imports tenant table \`resources\``]);
    }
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
    expect(findTenantAccess("test/fixture.ts", fixture, tenantTables)).toEqual([]);
    expect(
      findTenantAccess(
        "app/server/repo/fixture.ts",
        'import { tenants } from "../db/schema";\nexport const one = (db: Db) => db.query.tenants.findFirst();\nd1.prepare("SELECT * FROM tenants");',
        tenantTables,
      ),
    ).toEqual([]);
  });
});
