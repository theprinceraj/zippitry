import { env } from "cloudflare:workers";
import { eq, inArray } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/client";
import { uuidv7 } from "~/server/db/ids";
import {
  AUDIT_ACTIONS,
  AUDIT_TARGETS,
  AUTH_PROVIDERS,
  authAccounts,
  oneOf,
  PLATFORM_ROLES,
  sessions,
  STORAGE_MODES,
  TENANT_STATUSES,
  tenantInsertSchema,
  tenants,
  tenantUpdateSchema,
  userInsertSchema,
  users,
} from "~/server/db/schema";

const db = getDb(env.DB);

// Drizzle wraps D1 errors ("Failed query: ..."); the SQLite reason is on `cause`.
async function failureReason(query: PromiseLike<unknown>): Promise<string> {
  try {
    await query;
  } catch (error) {
    return error instanceof Error ? String(error.cause) : String(error);
  }
  return "query succeeded";
}

async function newUser(email: string | null = null) {
  const [user] = await db.insert(users).values({ email }).returning();
  return user;
}

describe("uuidv7", () => {
  it("is a version-7, variant-10 UUID", () => {
    expect(uuidv7()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("encodes the timestamp first, so IDs sort by time", () => {
    const t = Date.UTC(2026, 11, 13);
    const id = uuidv7(t);
    expect(id.slice(0, 8) + id.slice(9, 13)).toBe(t.toString(16).padStart(12, "0"));
    expect(uuidv7(t) < uuidv7(t + 1)).toBe(true);
  });
});

describe("migrated schema", () => {
  it("round-trips a user, account, session and tenant", async () => {
    const user = await newUser("a@example.com");
    await db.insert(authAccounts).values({
      userId: user.id,
      provider: "x",
      providerUserId: "123",
      username: "shara",
    });
    await db
      .insert(sessions)
      .values({ id: "hash-1", userId: user.id, expiresAt: new Date(Date.now() + 60_000) });
    const [tenant] = await db
      .insert(tenants)
      .values({ ownerUserId: user.id, handle: "shara", displayName: "Shara" })
      .returning();

    expect(user.createdAt).toBeInstanceOf(Date);
    expect(tenant).toMatchObject({
      status: "active",
      storageMode: "trial",
      trialBytesUsed: 0,
      socials: {},
    });
    const [account] = await db.select().from(authAccounts).where(eq(authAccounts.userId, user.id));
    expect(account.provider).toBe("x");
  });

  it("allows one owner per tenant and unique handles", async () => {
    const owner = await newUser();
    await db.insert(tenants).values({ ownerUserId: owner.id, handle: "one", displayName: "One" });
    expect(
      await failureReason(
        db.insert(tenants).values({ ownerUserId: owner.id, handle: "two", displayName: "Two" }),
      ),
    ).toContain("UNIQUE constraint failed: tenants.owner_user_id");
    const other = await newUser();
    expect(
      await failureReason(
        db.insert(tenants).values({ ownerUserId: other.id, handle: "one", displayName: "One" }),
      ),
    ).toContain("UNIQUE constraint failed: tenants.handle");
  });

  it("rejects an uppercase handle at the database", async () => {
    const owner = await newUser();
    expect(
      await failureReason(
        db.insert(tenants).values({ ownerUserId: owner.id, handle: "Upper", displayName: "U" }),
      ),
    ).toContain("CHECK constraint failed");
  });

  it("keeps email unique among live users and frees it on soft delete", async () => {
    const first = await newUser("dup@example.com");
    expect(await failureReason(newUser("dup@example.com"))).toContain(
      "UNIQUE constraint failed: users.email",
    );
    await newUser(null);
    await newUser(null); // NULLs never collide

    await db.update(users).set({ deletedAt: new Date() }).where(eq(users.id, first.id));
    await expect(newUser("dup@example.com")).resolves.toMatchObject({ email: "dup@example.com" });
  });

  it("keeps provider accounts unique among live rows and frees them on soft delete", async () => {
    const first = await newUser();
    const account = { provider: "google", providerUserId: "g-1" } as const;
    await db.insert(authAccounts).values({ ...account, userId: first.id });
    const second = await newUser();
    expect(
      await failureReason(db.insert(authAccounts).values({ ...account, userId: second.id })),
    ).toContain("UNIQUE constraint failed: auth_accounts.provider, auth_accounts.provider_user_id");

    await db
      .update(authAccounts)
      .set({ deletedAt: new Date() })
      .where(eq(authAccounts.userId, first.id));
    const [reused] = await db
      .insert(authAccounts)
      .values({ ...account, userId: second.id })
      .returning();
    expect(reused.userId).toBe(second.id);
  });

  it("has no ON DELETE or ON UPDATE actions on any foreign key (SPEC §5 table recreation relies on it)", async () => {
    const { results } = await env.DB.prepare(
      `SELECT m.name AS tbl, f."table" AS ref, f.on_delete, f.on_update
         FROM sqlite_master m, pragma_foreign_key_list(m.name) f
        WHERE m.type = 'table'`,
    ).all<{ tbl: string; ref: string; on_delete: string; on_update: string }>();
    expect(results.length).toBeGreaterThan(0);
    const actions = results.filter(
      (r) => r.on_delete !== "NO ACTION" || r.on_update !== "NO ACTION",
    );
    expect(actions).toEqual([]);
  });

  it("does not cascade: a user with sessions or a tenant cannot be hard-deleted", async () => {
    const user = await newUser();
    await db
      .insert(sessions)
      .values({ id: "hash-fk", userId: user.id, expiresAt: new Date(Date.now() + 60_000) });
    expect(await failureReason(db.delete(users).where(eq(users.id, user.id)))).toContain(
      "FOREIGN KEY constraint failed",
    );
  });
});

// Raw SQL, as a seed script or data migration would write it: no ORM defaults, no Zod.
const raw = (query: string, ...values: unknown[]) =>
  env.DB.prepare(query)
    .bind(...values)
    .run();
async function rawFailure(query: string, ...values: unknown[]): Promise<string> {
  try {
    await raw(query, ...values);
  } catch (error) {
    return String(error);
  }
  return "query succeeded";
}
// Runs a migration's statements in one transaction, as `wrangler d1 migrations apply` does.
const runMigration = (queries: string[]) => env.DB.batch(queries.map((q) => env.DB.prepare(q)));
const rawUser = async () => {
  const id = uuidv7();
  await raw("INSERT INTO users (id) VALUES (?)", id);
  return id;
};
const insertTenant = async (fields: Record<string, string>) => {
  const row = { id: uuidv7(), owner_user_id: await rawUser(), display_name: "D", ...fields };
  const cols = Object.keys(row);
  return rawFailure(
    `INSERT INTO tenants (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    ...Object.values(row),
  );
};

describe("database rules for raw SQL", () => {
  it("moved workspaces connected before 0013 to their own bucket, and no others", async () => {
    const migration = env.TEST_MIGRATIONS.find(({ name }) => name.startsWith("0013_"));
    const backfill = migration?.queries.find((query) => query.includes("UPDATE `tenants`"));
    const ids: string[] = [];
    for (const handle of ["m13-connected", "m13-trial"]) {
      const id = uuidv7();
      ids.push(id);
      expect(await insertTenant({ id, handle })).toBe("query succeeded");
    }
    await raw(
      `INSERT INTO storage_conns (tenant_id, cf_account_id, bucket, access_key_id, secret_ct, secret_iv, key_version, status)
       VALUES (?, ?, 'bucket', ?, 'ct', 'iv', 1, 'ok')`,
      ids[0],
      "a".repeat(32),
      "c".repeat(32),
    );
    await runMigration([backfill ?? ""]);
    const modes = await db
      .select({ id: tenants.id, mode: tenants.storageMode })
      .from(tenants)
      .where(inArray(tenants.id, ids));
    expect(new Map(modes.map(({ id, mode }) => [id, mode]))).toEqual(
      new Map([
        [ids[0], "byo"],
        [ids[1], "trial"],
      ]),
    );
  });

  it("accepts every enum value from the shared arrays and rejects others", async () => {
    for (const role of PLATFORM_ROLES) {
      await raw("INSERT INTO users (id, platform_role) VALUES (?, ?)", uuidv7(), role);
    }
    expect(
      await rawFailure("INSERT INTO users (id, platform_role) VALUES (?, 'owner')", uuidv7()),
    ).toContain("CHECK constraint failed: users_platform_role");

    const userId = await rawUser();
    const account = "INSERT INTO auth_accounts (id, user_id, provider, provider_user_id)";
    for (const provider of AUTH_PROVIDERS) {
      await raw(`${account} VALUES (?, ?, ?, ?)`, uuidv7(), userId, provider, uuidv7());
    }
    expect(await rawFailure(`${account} VALUES (?, ?, 'github', '1')`, uuidv7(), userId)).toContain(
      "CHECK constraint failed: auth_accounts_provider",
    );

    for (const [i, status] of TENANT_STATUSES.entries()) {
      expect(await insertTenant({ handle: `status-${i}`, status })).toBe("query succeeded");
    }
    for (const [i, mode] of STORAGE_MODES.entries()) {
      expect(await insertTenant({ handle: `mode-${i}`, storage_mode: mode })).toBe(
        "query succeeded",
      );
    }
    expect(await insertTenant({ handle: "bad-status", status: "banned" })).toContain(
      "CHECK constraint failed: tenants_status",
    );
    expect(await insertTenant({ handle: "bad-mode", storage_mode: "s3" })).toContain(
      "CHECK constraint failed: tenants_storage_mode",
    );
  });

  it("enforces the full handle format but leaves reserved names to the code", async () => {
    for (const handle of ["abc", "a-b", "x1-2-3", "a".repeat(30), "admin"]) {
      expect(await insertTenant({ handle })).toBe("query succeeded");
    }
    for (const handle of ["ab", "a".repeat(31), "-ab", "ab-", "Upper", "its_shara", "a.b", "a b"]) {
      expect(await insertTenant({ handle })).toContain("CHECK constraint failed: tenants_handle");
    }
  });

  it("rejects an embedded NUL and `--` as the 3rd and 4th characters in a handle", async () => {
    // GLOB and length() stop at a NUL, so "abc\0${}" passed the older CHECK.
    for (const handle of ["abc\0${}", "abc\0", "xn--80ak6aa92e", "ab--cd"]) {
      expect(await insertTenant({ handle })).toContain("CHECK constraint failed: tenants_handle");
    }
    for (const handle of ["a--b", "abc--d"]) {
      expect(await insertTenant({ handle })).toBe("query succeeded");
    }
  });

  it("limits suspended_from and the audit enums in raw SQL", async () => {
    const userId = await rawUser();
    const tenantId = uuidv7();
    await raw(
      "INSERT INTO tenants (id, owner_user_id, handle, display_name) VALUES (?, ?, ?, 'T')",
      tenantId,
      userId,
      `c-${tenantId.slice(-12)}`,
    );
    const resource = "INSERT INTO resources (id, tenant_id, slug, title, suspended_from) VALUES";
    for (const from of [null, "draft", "published"]) {
      await raw(`${resource} (?, ?, ?, 'R', ?)`, uuidv7(), tenantId, uuidv7(), from);
    }
    expect(
      await rawFailure(`${resource} (?, ?, 'bad', 'R', 'suspended')`, uuidv7(), tenantId),
    ).toContain("CHECK constraint failed: resources_suspended_from");

    const audit =
      "INSERT INTO admin_audit (id, admin_user_id, target_id, action, target_type) VALUES (?, ?, 'x', ?, ?)";
    for (const action of AUDIT_ACTIONS) await raw(audit, uuidv7(), userId, action, "tenant");
    for (const target of AUDIT_TARGETS) await raw(audit, uuidv7(), userId, "suspend", target);
    expect(await rawFailure(audit, uuidv7(), userId, "ban", "tenant")).toContain(
      "CHECK constraint failed: admin_audit_action",
    );
    expect(await rawFailure(audit, uuidv7(), userId, "suspend", "user")).toContain(
      "CHECK constraint failed: admin_audit_target_type",
    );
  });

  it("doubles single quotes in enum CHECK values", () => {
    const { sql } = new SQLiteSyncDialect().sqlToQuery(oneOf(users.platformRole, ["a", "it's"]));
    expect(sql).toBe(`"users"."platform_role" in ('a', 'it''s')`);
  });

  // Changing a CHECK recreates the table (SPEC §5). D1 enforces foreign keys and ignores
  // `PRAGMA foreign_keys=OFF`, so recreating a table that has child rows must defer them instead.
  it("recreates tenants with child rows only when foreign keys are deferred", async () => {
    const tenantId = uuidv7();
    await raw(
      "INSERT INTO tenants (id, owner_user_id, handle, display_name) VALUES (?, ?, ?, 'P')",
      tenantId,
      await rawUser(),
      `parent-${tenantId.slice(-8)}`,
    );
    await raw(
      "INSERT INTO resources (id, tenant_id, slug, title) VALUES (?, ?, 'child', 'C')",
      uuidv7(),
      tenantId,
    );
    const recreate = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0003_"));
    if (!recreate) throw new Error("migration 0003 not found");
    const pragmaOff = recreate.queries.map((q) =>
      q.replace("PRAGMA defer_foreign_keys = on", "PRAGMA foreign_keys=OFF"),
    );
    await expect(runMigration(pragmaOff)).rejects.toThrow("FOREIGN KEY constraint failed");
    await runMigration(recreate.queries);
    const children = await env.DB.prepare("SELECT count(*) AS n FROM resources WHERE tenant_id = ?")
      .bind(tenantId)
      .first("n");
    expect(children).toBe(1);
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });

  it("stamps created_at and updated_at in epoch ms when a raw insert omits them", async () => {
    const before = Date.now();
    const userId = await rawUser();
    await raw(
      "INSERT INTO auth_accounts (id, user_id, provider, provider_user_id) VALUES (?, ?, 'x', ?)",
      uuidv7(),
      userId,
      uuidv7(),
    );
    await raw("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, 0)", uuidv7(), userId);
    expect(await insertTenant({ handle: "stamped" })).toBe("query succeeded");
    const after = Date.now();

    const stamps = await env.DB.prepare(
      `SELECT created_at AS t FROM users WHERE id = ?1
       UNION ALL SELECT created_at FROM auth_accounts WHERE user_id = ?1
       UNION ALL SELECT created_at FROM sessions WHERE user_id = ?1
       UNION ALL SELECT created_at FROM tenants WHERE handle = 'stamped'
       UNION ALL SELECT updated_at FROM tenants WHERE handle = 'stamped'`,
    )
      .bind(userId)
      .all<{ t: unknown }>();
    expect(stamps.results).toHaveLength(5);
    for (const { t } of stamps.results) {
      expect(Number.isInteger(t)).toBe(true);
      // SQLite's clock and Date.now() can differ by a few ms; seconds would be ~1000x smaller.
      expect(t).toBeGreaterThanOrEqual(before - 1000);
      expect(t).toBeLessThanOrEqual(after + 1000);
    }
  });
});

describe("write schemas", () => {
  const base = { ownerUserId: "u", handle: "shara", displayName: "Shara" };

  // Applying these schemas on every write is the repo layer's job (#8), which tests it there.
  it("accepts valid socials and rejects invalid ones on write", () => {
    const row: typeof tenants.$inferInsert = {
      ...base,
      // @ts-expect-error the column type is z.infer of socialsSchema, so unknown platforms don't compile
      socials: { mastodon: "shara" },
    };
    expect(tenantInsertSchema.safeParse(row).success).toBe(false);

    expect(
      tenantInsertSchema.safeParse({ ...base, socials: { x: "itsshara_ai", youtube: "shara.ai" } })
        .success,
    ).toBe(true);
    for (const socials of [
      { x: "@itsshara" }, // handles are stored without "@"
      { x: "way_too_long_for_x" },
      { instagram: "https://instagram.com/shara" },
      { instagram: ".shara" },
      { tiktok: "sha..ra" },
      { mastodon: "shara" }, // unknown platform
      "itsshara",
    ]) {
      expect(tenantInsertSchema.safeParse({ ...base, socials })).toMatchObject({ success: false });
    }
    expect(tenantUpdateSchema.safeParse({ socials: { tiktok: "a" } }).success).toBe(false);
  });

  it("requires a handle on insert", () => {
    expect(tenantInsertSchema.safeParse({ ownerUserId: "u", displayName: "S" }).success).toBe(
      false,
    );
  });

  it("lowercases handles and rejects reserved or malformed ones", () => {
    expect(tenantInsertSchema.parse({ ...base, handle: " Shara " }).handle).toBe("shara");
    for (const handle of ["admin", "sh", "its_shara", "xn--80ak6aa92e", "sh\0ara"]) {
      expect(tenantInsertSchema.safeParse({ ...base, handle })).toMatchObject({ success: false });
    }
  });

  it("takes enum values from the shared arrays", () => {
    for (const status of TENANT_STATUSES) {
      expect(tenantUpdateSchema.safeParse({ status }).success).toBe(true);
    }
    expect(tenantUpdateSchema.safeParse({ status: "banned" }).success).toBe(false);
    expect(tenantUpdateSchema.safeParse({ storageMode: "s3" }).success).toBe(false);
    expect(tenantUpdateSchema.safeParse({ trialBytesUsed: -1 }).success).toBe(false);
  });

  it("validates user email when present", () => {
    expect(userInsertSchema.safeParse({}).success).toBe(true);
    expect(userInsertSchema.safeParse({ email: null }).success).toBe(true);
    expect(userInsertSchema.safeParse({ email: "a@example.com" }).success).toBe(true);
    expect(userInsertSchema.parse({ email: " Shara@Example.COM " }).email).toBe(
      "shara@example.com",
    );
    expect(userInsertSchema.safeParse({ email: "nope" }).success).toBe(false);
    expect(userInsertSchema.safeParse({ platformRole: "owner" }).success).toBe(false);
  });
});
