import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/client";
import { uuidv7 } from "~/server/db/ids";
import {
  authAccounts,
  sessions,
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
    for (const handle of ["admin", "sh", "its_shara"]) {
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
