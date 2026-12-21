import { env } from "cloudflare:workers";
import { desc, eq, sql } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { createInsertSchema, createUpdateSchema } from "drizzle-zod";
import { beforeAll, describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";

import { getDb } from "~/server/db/client";
import { uuidv7 } from "~/server/db/ids";
import { userInsertSchema, users, userUpdateSchema } from "~/server/db/schema";
import { handleScope, PLATFORM_SCOPE, tenantScope, type TenantScope } from "~/server/repo/scope";
import { scopedTable } from "~/server/repo/scoped";
import { createTenant, findTenantByHandle, getTenant, updateTenant } from "~/server/repo/tenants";

import { handleCacheEntry } from "./handle-cache";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };

// A test-only tenant-owned table with a JSON column; real ones arrive with their own issues.
const metaSchema = z.strictObject({ tag: z.string().min(1) });
const notes = sqliteTable("test_notes", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => uuidv7()),
  tenantId: text("tenant_id").notNull(),
  body: text("body").notNull(),
  meta: text("meta", { mode: "json" }).$type<z.infer<typeof metaSchema>>(),
});
const meta = metaSchema.nullable().optional();
const noteInsertSchema = createInsertSchema(notes, { meta });
const noteUpdateSchema = createUpdateSchema(notes, { meta });
const noteRows = scopedTable(notes, {
  scopeKey: "tenantId",
  insertSchema: noteInsertSchema,
  updateSchema: noteUpdateSchema,
});

const A = tenantScope("tenant-a");
const B = tenantScope("tenant-b");

beforeAll(async () => {
  await env.DB.exec(
    "CREATE TABLE IF NOT EXISTS test_notes (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, body TEXT NOT NULL, meta TEXT)",
  );
});

async function seed() {
  const [a] = await noteRows.insert(A, db, { body: "a1" });
  const [b] = await noteRows.insert(B, db, { body: "b1" });
  return { a, b };
}

async function newTenant(handle: string) {
  const [owner] = await db.insert(users).values({}).returning();
  return createTenant(ctx, { ownerUserId: owner.id, handle, displayName: handle });
}

describe("scoped repository helper", () => {
  it("stamps the scope's tenant on insert, even if the caller sneaks one in", async () => {
    const sneaky = { body: "x", tenantId: "tenant-b" };
    const [row] = await noteRows.insert(A, db, sneaky);
    expect(row.tenantId).toBe("tenant-a");
  });

  it("never selects another tenant's rows", async () => {
    const { a, b } = await seed();
    const rows = await noteRows.select(A, db);
    expect(rows.map((r) => r.id)).toContain(a.id);
    expect(rows.every((r) => r.tenantId === "tenant-a")).toBe(true);
    // Even a filter that names B's row returns nothing in A's scope.
    expect(await noteRows.select(A, db, { where: eq(notes.id, b.id) })).toEqual([]);
  });

  it("keeps the tenant filter when a raw filter contains OR", async () => {
    const { b } = await seed();
    const leaky = sql`${notes.id} = ${b.id} or 1 = 1`;
    const rows = await noteRows.select(A, db, { where: leaky });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.tenantId === "tenant-a")).toBe(true);
    const updated = await noteRows.update(A, db, { body: "a-edit" }, leaky);
    expect(updated.every((r) => r.tenantId === "tenant-a")).toBe(true);
    // Unbracketed, this would delete B's row; the select below would then find nothing.
    const reachB = sql`${notes.id} = ${b.id} or ${notes.tenantId} = 'tenant-b'`;
    expect(await noteRows.delete(A, db, reachB)).toEqual([]);
    const [still] = await noteRows.select(B, db, { where: eq(notes.id, b.id) });
    expect(still.body).toBe("b1");
  });

  it("never updates or deletes another tenant's rows", async () => {
    const { b } = await seed();
    expect(await noteRows.update(A, db, { body: "hacked" }, eq(notes.id, b.id))).toEqual([]);
    expect(await noteRows.delete(A, db, eq(notes.id, b.id))).toEqual([]);
    const [still] = await noteRows.select(B, db, { where: eq(notes.id, b.id) });
    expect(still.body).toBe("b1");
  });

  it("cannot move a row to another tenant through update", async () => {
    const { a } = await seed();
    const sneaky = { body: "moved", tenantId: "tenant-b" };
    const [row] = await noteRows.update(A, db, sneaky, eq(notes.id, a.id));
    expect(row).toMatchObject({ body: "moved", tenantId: "tenant-a" });
  });

  it("rejects an update that only sets the scope column", async () => {
    const { a } = await seed();
    const onlyScope = { tenantId: "tenant-b" };
    // @ts-expect-error the type already rejects it; this checks the runtime guard
    await expect(noteRows.update(A, db, onlyScope, eq(notes.id, a.id))).rejects.toThrow(
      "no columns to set",
    );
  });

  it("reaches every tenant under PLATFORM_SCOPE", async () => {
    const { a, b } = await seed();
    const ids = (await noteRows.select(PLATFORM_SCOPE, db)).map((r) => r.id);
    expect(ids).toEqual(expect.arrayContaining([a.id, b.id]));
    const updated = await noteRows.update(PLATFORM_SCOPE, db, { body: "x" }, eq(notes.id, b.id));
    expect(updated).toMatchObject([{ id: b.id, body: "x" }]);
    const deleted = await noteRows.delete(PLATFORM_SCOPE, db, eq(notes.id, b.id));
    expect(deleted).toMatchObject([{ id: b.id }]);
  });

  it("supports partial selects, ordering and limits with Drizzle's inferred types", async () => {
    const { a } = await seed();
    const rows = await noteRows.selectFields(
      A,
      db,
      { id: notes.id, body: notes.body },
      { where: eq(notes.id, a.id) },
    );
    expect(rows).toEqual([{ id: a.id, body: "a1" }]);
    expectTypeOf(rows).toEqualTypeOf<{ id: string; body: string }[]>();

    const latest = await noteRows.select(A, db, { orderBy: [desc(notes.id)], limit: 1 });
    expect(latest).toHaveLength(1);
    // An offset alone still works (SQLite needs a LIMIT before OFFSET).
    const all = await noteRows.select(A, db);
    expect(await noteRows.select(A, db, { offset: 1 })).toHaveLength(all.length - 1);
    expectTypeOf(latest).toEqualTypeOf<(typeof notes.$inferSelect)[]>();
  });

  it("validates JSON columns with the registered write schemas", async () => {
    await expect(noteRows.insert(A, db, { body: "x", meta: { tag: "" } })).rejects.toThrow(
      z.ZodError,
    );
    const { a } = await seed();
    const bad = { meta: { tag: "ok", extra: 1 } };
    await expect(noteRows.update(A, db, bad, eq(notes.id, a.id))).rejects.toThrow(z.ZodError);
  });

  it("enforces scopes at the type level", () => {
    // @ts-expect-error a hand-built object is not a TenantScope
    const forged: TenantScope = { kind: "tenant", tenantId: "tenant-b" };
    expect(forged.tenantId).toBe("tenant-b");
    expectTypeOf(noteRows.insert).parameter(0).toEqualTypeOf<TenantScope>();
    expectTypeOf(noteRows.insert).parameter(2).not.toHaveProperty("tenantId");
    expectTypeOf(noteRows.update).parameter(2).not.toHaveProperty("tenantId");
  });

  it("only accepts write schemas built for its table", () => {
    scopedTable(notes, {
      scopeKey: "tenantId",
      // @ts-expect-error users' insert schema does not produce a test_notes row
      insertSchema: userInsertSchema,
      updateSchema: noteUpdateSchema,
    });
    expect(
      scopedTable(users, {
        scopeKey: "id",
        insertSchema: userInsertSchema,
        updateSchema: userUpdateSchema,
      }),
    ).toHaveProperty("insert");
  });

  it("scopes a statement to the tenant that holds the handle", async () => {
    const mine = await newTenant("by-handle");
    const theirs = await newTenant("by-handle-other");
    const [note] = await noteRows.insert(tenantScope(mine.id), db, { body: "mine" });
    await noteRows.insert(tenantScope(theirs.id), db, { body: "theirs" });
    const read = (handle: string, where?: ReturnType<typeof sql>) =>
      db.batch([noteRows.statement(handleScope(handle), db, { id: notes.id }, { where })]);
    expect(await read("By-Handle")).toEqual([[{ id: note.id }]]);
    expect(await read("by-handle", sql`1 = 0 or 1 = 1`)).toEqual([[{ id: note.id }]]);
    expect(await read("nobody-has-this")).toEqual([[]]);
  });

  it("takes a handle scope only for statements, and only one it issued", async () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- misuse under test
    const misused = handleScope("by-handle") as unknown as TenantScope;
    await expect(noteRows.select(misused, db)).rejects.toThrow("Not a scope issued");
    await expect(noteRows.delete(misused, db)).rejects.toThrow("Not a scope issued");
    const copied = { ...handleScope("by-handle") };
    expect(() => noteRows.statement(copied, db, { id: notes.id })).toThrow("Not a scope issued");
  });

  it("rejects scopes it did not issue at runtime, failing closed", async () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the forgery under test
    const forged = { kind: "tenant", tenantId: "tenant-b" } as unknown as TenantScope;
    const copied = { ...A };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the forgery under test
    const unknown = { kind: "platform" } as unknown as TenantScope;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- misuse under test
    const platform = PLATFORM_SCOPE as unknown as TenantScope;
    await expect(noteRows.insert(platform, db, { body: "x" })).rejects.toThrow(
      "insert needs a tenant scope",
    );
    for (const scope of [forged, copied, unknown]) {
      await expect(noteRows.select(scope, db)).rejects.toThrow("Not a scope issued");
      await expect(noteRows.insert(scope, db, { body: "x" })).rejects.toThrow("Not a scope issued");
      await expect(noteRows.delete(scope, db)).rejects.toThrow("Not a scope issued");
      await expect(noteRows.selectFields(scope, db, { id: notes.id })).rejects.toThrow(
        "Not a scope issued",
      );
    }
  });
});

describe("tenants repo", () => {
  it("rejects invalid socials on insert and update", async () => {
    const [owner] = await db.insert(users).values({}).returning();
    await expect(
      createTenant(ctx, {
        ownerUserId: owner.id,
        handle: "bad-socials",
        displayName: "B",
        socials: { x: "@nope" },
      }),
    ).rejects.toThrow(z.ZodError);
    const tenant = await newTenant("good-socials");
    await expect(
      updateTenant(tenantScope(tenant.id), ctx, { socials: { instagram: ".dot" } }),
    ).rejects.toThrow(z.ZodError);
  });

  it("only reads and writes its own row", async () => {
    const mine = await newTenant("mine");
    const theirs = await newTenant("theirs");
    expect((await getTenant(tenantScope(mine.id), ctx))?.id).toBe(mine.id);
    await updateTenant(tenantScope(mine.id), ctx, { bio: "hello" });
    expect((await getTenant(tenantScope(mine.id), ctx))?.bio).toBe("hello");
    expect((await getTenant(tenantScope(theirs.id), ctx))?.bio).toBeNull();
  });

  it("finds a tenant by handle and caches the answer for 60 s", async () => {
    const tenant = await newTenant("cached");
    const before = Date.now();
    expect(await findTenantByHandle(ctx, "cached")).toMatchObject({
      id: tenant.id,
      status: "active",
      tenant: { handle: "cached" },
    });
    expect(await handleCacheEntry("cached")).toEqual({ ref: { id: tenant.id, status: "active" } });

    const { keys } = await env.KV.list({ prefix: "tenant-by-handle:cached" });
    const expiresMs = (keys[0]?.expiration ?? 0) * 1000;
    expect(expiresMs).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000 + 59_000);
    expect(expiresMs).toBeLessThanOrEqual(Date.now() + 61_000);

    // The row's current status wins over the cached one.
    await env.DB.prepare("UPDATE tenants SET status = 'suspended' WHERE id = ?")
      .bind(tenant.id)
      .run();
    expect(await findTenantByHandle(ctx, "cached")).toMatchObject({ status: "suspended" });
  });

  it("reads the tenant and a page's rows in one D1 round trip, cached or not", async () => {
    const tenant = await newTenant("one-trip");
    const scope = tenantScope(tenant.id);
    const [note] = await noteRows.insert(scope, db, { body: "n" });
    await noteRows.insert(tenantScope((await newTenant("one-trip-other")).id), db, { body: "o" });
    const batch = vi.spyOn(env.DB, "batch");
    const prepare = vi.spyOn(env.DB, "prepare");
    const lookup = () =>
      findTenantByHandle(ctx, "one-trip", (by, d1) => noteRows.statement(by, d1, { id: notes.id }));
    try {
      for (const cached of [false, true]) {
        batch.mockClear();
        prepare.mockClear();
        expect(await lookup()).toMatchObject({ id: tenant.id, rows: [{ id: note.id }] });
        expect(batch, `cached: ${cached}`).toHaveBeenCalledTimes(1);
        // Both statements went in that batch; nothing ran on its own.
        expect(prepare).toHaveBeenCalledTimes(2);
        await handleCacheEntry("one-trip");
      }
      // Suspended or deleted behind the cache's back: its rows are dropped, cached or not.
      for (const status of ["suspended", "deleted"]) {
        await env.DB.prepare("UPDATE tenants SET status = ? WHERE id = ?")
          .bind(status, tenant.id)
          .run();
        await env.KV.put(
          "tenant-by-handle:one-trip",
          JSON.stringify({ ref: { id: tenant.id, status: "active" } }),
        );
        expect(await lookup()).toMatchObject({ status, rows: [] });
        await env.KV.delete("tenant-by-handle:one-trip");
        expect(await lookup()).toMatchObject({ status, rows: [] });
        await handleCacheEntry("one-trip");
      }
      batch.mockClear();
      await env.KV.put("tenant-by-handle:one-trip", JSON.stringify({ ref: null }));
      expect(await lookup()).toBeNull();
      expect(batch).not.toHaveBeenCalled();
    } finally {
      batch.mockRestore();
      prepare.mockRestore();
    }
  });

  it("caches unknown handles and clears that entry when the handle is claimed", async () => {
    expect(await findTenantByHandle(ctx, "later")).toBeNull();
    expect(await handleCacheEntry("later")).toEqual({ ref: null });
    const tenant = await newTenant("later");
    expect(await findTenantByHandle(ctx, "later")).toMatchObject({ id: tenant.id });
  });

  it("clears both handles' entries when a tenant's handle or status changes", async () => {
    const tenant = await newTenant("before");
    const scope = tenantScope(tenant.id);
    await findTenantByHandle(ctx, "before");
    await handleCacheEntry("before");
    expect(await findTenantByHandle(ctx, "after")).toBeNull();
    await handleCacheEntry("after"); // cached as unknown

    await updateTenant(scope, ctx, { status: "suspended" });
    expect(await findTenantByHandle(ctx, "before")).toMatchObject({ status: "suspended" });
    await handleCacheEntry("before");

    await updateTenant(scope, ctx, { handle: "after" });
    expect(await findTenantByHandle(ctx, "before")).toBeNull();
    expect(await findTenantByHandle(ctx, "after")).toMatchObject({ id: tenant.id });
  });

  it("ignores letter case in lookups", async () => {
    const tenant = await newTenant("mixed");
    expect(await findTenantByHandle(ctx, "MiXeD")).toMatchObject({ id: tenant.id });
  });

  it("still answers when the cache fails", async () => {
    const tenant = await newTenant("kv-down");
    const broken = {
      get: () => Promise.reject(new Error("kv down")),
      put: () => Promise.reject(new Error("429")),
      delete: () => Promise.reject(new Error("429")),
    };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stub for the methods used
    const failing = { db, kv: broken as unknown as KVNamespace };
    await expect(findTenantByHandle(failing, "kv-down")).resolves.toMatchObject({ id: tenant.id });
    await expect(
      updateTenant(tenantScope(tenant.id), failing, { status: "suspended" }),
    ).resolves.toMatchObject({ status: "suspended" });
  });
});
