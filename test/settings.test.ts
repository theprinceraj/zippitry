import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/client";
import { handleHolds, tenants, users } from "~/server/db/schema";
import { tenantScope } from "~/server/repo/scope";
import {
  createTenant,
  findTenantByHandle,
  HANDLE_HOLD_MS,
  HANDLE_HOLDS_MAX,
  HandleHoldLimitError,
  TenantConflictError,
  updateTenant,
} from "~/server/repo/tenants";
import { startSession } from "~/server/session";

import { handleCacheEntry } from "./handle-cache";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const APP = "http://app.localhost";

async function workspace(handle: string, status: "active" | "suspended" | "deleted" = "active") {
  const [user] = await db.insert(users).values({ name: handle }).returning();
  const tenant = await createTenant(ctx, {
    ownerUserId: user.id,
    handle,
    displayName: `Name ${handle}`,
    status,
  });
  const cookie = (await startSession(db, user.id)).split(";")[0];
  return { user, tenant, cookie };
}

function fetchApp(path: string, cookie?: string, form?: Record<string, string>) {
  return exports.default.fetch(`${APP}${path}`, {
    redirect: "manual",
    headers: new Headers(cookie ? { Cookie: cookie } : {}),
    ...(form && { method: "POST", body: new URLSearchParams(form) }),
  });
}

const rowOf = async (id: string) => (await db.select().from(tenants).where(eq(tenants.id, id)))[0];

// A full, valid form for `handle`; tests override single fields.
const formFor = (handle: string, overrides: Record<string, string> = {}) => ({
  handle,
  displayName: "Shara K",
  bio: "",
  "socials.x": "",
  "socials.instagram": "",
  "socials.tiktok": "",
  "socials.youtube": "",
  ...overrides,
});

describe("/settings access", () => {
  it("sends signed-out visitors to /login and is a 404 off app.<root>", async () => {
    const res = await fetchApp("/settings");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/login?redirectTo=%2Fsettings");
    expect((await exports.default.fetch("http://localhost/settings")).status).toBe(404);
  });

  it("sends a user without a workspace to /onboarding", async () => {
    const [user] = await db.insert(users).values({}).returning();
    const cookie = (await startSession(db, user.id)).split(";")[0];
    const res = await fetchApp("/settings", cookie);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/onboarding");
  });

  it("is linked from the dashboard and shows the current profile", async () => {
    const { tenant, cookie } = await workspace("settings-view");
    await updateTenant(tenantScope(tenant.id), ctx, { bio: "My bio", socials: { x: "shara_k" } });
    expect(await (await fetchApp("/", cookie)).text()).toContain('href="/settings"');
    const res = await fetchApp("/settings", cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('value="settings-view"');
    expect(html).toContain('value="Name settings-view"');
    expect(html).toContain("My bio</textarea>");
    expect(html).toContain('value="shara_k"');
  });
});

describe("/settings saves", () => {
  it("saves name, bio and socials, normalizing handles and dropping empty ones", async () => {
    const { tenant, cookie } = await workspace("settings-save");
    await updateTenant(tenantScope(tenant.id), ctx, { socials: { tiktok: "old.tok" } });
    const res = await fetchApp(
      "/settings",
      cookie,
      formFor("settings-save", {
        // Invisible characters go, as in onboarding.
        displayName: "\u200b New Name \u202e",
        bio: " Hello there ",
        "socials.x": " @shara_k ",
        "socials.instagram": "@ shara.k",
        "socials.tiktok": "   ",
        "socials.youtube": "Shara-K",
      }),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Saved.");
    expect(html).toContain('value="shara_k"');
    expect(await rowOf(tenant.id)).toMatchObject({
      displayName: "New Name",
      bio: "Hello there",
      socials: { x: "shara_k", instagram: "shara.k", youtube: "Shara-K" },
    });
    expect((await rowOf(tenant.id)).socials).not.toHaveProperty("tiktok");

    // An emptied bio is stored as NULL.
    await fetchApp("/settings", cookie, formFor("settings-save"));
    expect(await rowOf(tenant.id)).toMatchObject({ bio: null, socials: {} });
  });

  it("ignores fields a creator may not set, such as status and owner", async () => {
    const { tenant, cookie } = await workspace("settings-extra");
    const other = await workspace("settings-other");
    const res = await fetchApp(
      "/settings",
      cookie,
      formFor("settings-extra", {
        id: other.tenant.id,
        ownerUserId: other.user.id,
        status: "suspended",
        storageMode: "byo",
      }),
    );
    expect(res.status).toBe(200);
    expect(await rowOf(tenant.id)).toMatchObject({
      ownerUserId: tenant.ownerUserId,
      status: "active",
      storageMode: "trial",
      displayName: "Shara K",
    });
  });
});

describe("/settings validation", () => {
  it("shows each problem inline and saves nothing", async () => {
    const { tenant, cookie } = await workspace("settings-bad");
    const cases = [
      [{ displayName: " " }, "Enter a display name."],
      [{ displayName: "x".repeat(81) }, "Use at most 80 characters."],
      [{ bio: "b".repeat(281) }, "Use at most 280 characters."],
      [{ handle: "bad_handle" }, "Use lowercase letters"],
      [{ handle: "ab" }, "Use 3 to 30 characters."],
      [{ handle: "admin" }, "That handle is reserved."],
      [{ "socials.x": "way_too_long_for_x" }, "Use 1 to 15 letters, digits or underscores."],
      [{ "socials.instagram": "shara..k" }, "no two in a row"],
      [{ "socials.tiktok": "s" }, "Use 2 to 24"],
      [{ "socials.youtube": "sh ara" }, "Use 3 to 30 letters, digits, periods, hyphens"],
    ] as const;
    for (const [override, message] of cases) {
      const res = await fetchApp("/settings", cookie, formFor("settings-bad", override));
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toContain(message);
      expect(html).toContain('aria-invalid="true"');
      expect(html).not.toContain("Saved.");
    }
    expect(await rowOf(tenant.id)).toMatchObject({
      handle: "settings-bad",
      displayName: "Name settings-bad",
      bio: null,
      socials: {},
    });
  });

  it("rejects a handle another workspace holds with an inline error", async () => {
    await workspace("settings-taken");
    const { tenant, cookie } = await workspace("settings-mine");
    const res = await fetchApp("/settings", cookie, formFor(" Settings-Taken "));
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toContain("That handle is taken.");
    expect(html).toContain('value="settings-taken"');
    expect((await rowOf(tenant.id)).handle).toBe("settings-mine");
  });

  it("turns a UNIQUE violation on update into TenantConflictError", async () => {
    await workspace("race-held");
    const { tenant } = await workspace("race-mover");
    const update = updateTenant(tenantScope(tenant.id), ctx, { handle: "race-held" });
    await expect(update).rejects.toThrow(TenantConflictError);
    await expect(update).rejects.toMatchObject({ column: "handle" });
  });
});

describe("/settings handle change", () => {
  it("moves the site to the new handle and clears both handles' cache entries", async () => {
    const { tenant, cookie } = await workspace("hop-old");
    expect(await findTenantByHandle(ctx, "hop-old")).toMatchObject({ id: tenant.id });
    expect(await findTenantByHandle(ctx, "hop-new")).toBeNull();
    await handleCacheEntry("hop-old");
    await handleCacheEntry("hop-new"); // cached as unknown

    const res = await fetchApp("/settings", cookie, formFor("Hop-New"));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('value="hop-new"');
    expect((await rowOf(tenant.id)).handle).toBe("hop-new");
    expect(await findTenantByHandle(ctx, "hop-old")).toBeNull();
    expect(await findTenantByHandle(ctx, "hop-new")).toMatchObject({ id: tenant.id });
  });

  it("leaves the cache alone when the handle does not change", async () => {
    const { cookie } = await workspace("stay-put");
    await findTenantByHandle(ctx, "stay-put");
    await handleCacheEntry("stay-put");
    await fetchApp("/settings", cookie, formFor("stay-put", { displayName: "Other" }));
    expect(await env.KV.get("tenant-by-handle:stay-put", "json")).not.toBeNull();
  });
});

const holdOf = async (handle: string) =>
  (await db.select().from(handleHolds).where(eq(handleHolds.handle, handle)))[0];
const expire = (handle: string) =>
  db
    .update(handleHolds)
    .set({ expiresAt: new Date(Date.now() - 1) })
    .where(eq(handleHolds.handle, handle));
const rename = (id: string, handle: string) => updateTenant(tenantScope(id), ctx, { handle });

describe("held handles", () => {
  it("holds the old handle for 30 days against other workspaces and onboarding", async () => {
    const mine = await workspace("held-old");
    const other = await workspace("held-other");
    const before = Date.now();
    await fetchApp("/settings", mine.cookie, formFor("held-new"));
    const hold = await holdOf("held-old");
    expect(hold.tenantId).toBe(mine.tenant.id);
    expect(hold.expiresAt.getTime()).toBeGreaterThanOrEqual(before + HANDLE_HOLD_MS);
    expect(hold.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + HANDLE_HOLD_MS);

    const res = await fetchApp("/settings", other.cookie, formFor("held-old"));
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("That handle is taken.");
    expect((await rowOf(other.tenant.id)).handle).toBe("held-other");
    // The refused rename holds nothing.
    expect(await holdOf("held-other")).toBeUndefined();

    const [user] = await db.insert(users).values({ name: "New" }).returning();
    const cookie = (await startSession(db, user.id)).split(";")[0];
    const claim = await fetchApp("/onboarding", cookie, {
      handle: "held-old",
      displayName: "New",
    });
    expect(claim.status).toBe(409);
    expect(await claim.text()).toContain("That handle is taken.");
    expect(await db.select().from(tenants).where(eq(tenants.ownerUserId, user.id))).toEqual([]);
    expect(await holdOf("held-old")).toEqual(hold);
  });

  it("lets the workspace take its handle back, which ends that hold", async () => {
    const { tenant, cookie } = await workspace("back-old");
    await rename(tenant.id, "back-new");
    const res = await fetchApp("/settings", cookie, formFor("back-old"));
    expect(res.status).toBe(200);
    expect((await rowOf(tenant.id)).handle).toBe("back-old");
    expect(await holdOf("back-old")).toBeUndefined();
    expect((await holdOf("back-new")).tenantId).toBe(tenant.id);
  });

  it("frees the handle once the hold expired, for a rename and for a new workspace", async () => {
    const mine = await workspace("expired-one");
    await rename(mine.tenant.id, "expired-two");
    await rename(mine.tenant.id, "expired-three");
    await expire("expired-one");
    await expire("expired-two");

    const mover = await workspace("expired-mover");
    expect(await rename(mover.tenant.id, "expired-one")).toMatchObject({ handle: "expired-one" });
    expect(await holdOf("expired-one")).toBeUndefined();
    expect((await workspace("expired-two")).tenant.handle).toBe("expired-two");
    expect(await holdOf("expired-two")).toBeUndefined();
    // Its next owner's rename holds it for them.
    await rename(mover.tenant.id, "expired-moved");
    expect((await holdOf("expired-one")).tenantId).toBe(mover.tenant.id);
  });

  it("keeps the old handle and saves nothing when the new one is taken", async () => {
    await workspace("lost-taken");
    const { tenant } = await workspace("lost-mine");
    await expect(rename(tenant.id, "lost-taken")).rejects.toThrow(TenantConflictError);
    expect(await holdOf("lost-mine")).toBeUndefined();
  });

  it("refuses to hold more than the limit, but still lets a held handle be taken back", async () => {
    const { tenant, cookie } = await workspace("many-0");
    for (let i = 1; i <= HANDLE_HOLDS_MAX; i++) await rename(tenant.id, `many-${i}`);
    const res = await fetchApp("/settings", cookie, formFor("many-more"));
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("You changed your handle too often.");
    expect((await rowOf(tenant.id)).handle).toBe(`many-${HANDLE_HOLDS_MAX}`);
    expect(await rename(tenant.id, "many-0")).toMatchObject({ handle: "many-0" });
  });

  it("keeps the limit when a workspace sends many renames at once", async () => {
    const { tenant } = await workspace("burst-old");
    const names = Array.from({ length: HANDLE_HOLDS_MAX + 10 }, (_, i) => `burst-${i}`);
    const results = await Promise.allSettled(names.map((name) => rename(tenant.id, name)));
    const refused = results.filter((r) => r.status === "rejected");
    expect(refused).toHaveLength(10);
    expect(refused.every((r) => r.reason instanceof HandleHoldLimitError)).toBe(true);
    const holds = await db.select().from(handleHolds).where(eq(handleHolds.tenantId, tenant.id));
    expect(holds).toHaveLength(HANDLE_HOLDS_MAX);
  });

  it("does not hold a handle when only other settings change", async () => {
    const { cookie } = await workspace("same-handle");
    await fetchApp("/settings", cookie, formFor("same-handle", { bio: "Hi" }));
    expect(await holdOf("same-handle")).toBeUndefined();
  });
});

describe("/settings in a suspended workspace", () => {
  it("is read-only: the page says so and a POST is rejected", async () => {
    const { tenant, cookie } = await workspace("frozen", "suspended");
    const page = await (await fetchApp("/settings", cookie)).text();
    expect(page).toContain("This workspace is suspended, so its settings cannot be changed.");
    expect(page).toMatch(/<fieldset[^>]*disabled/);

    const res = await fetchApp("/settings", cookie, formFor("frozen-new", { bio: "nope" }));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("This workspace is suspended");
    expect(await rowOf(tenant.id)).toMatchObject({ handle: "frozen", bio: null });
  });
  it("rejects a POST from a deleted workspace, which keeps its handle", async () => {
    const { tenant, cookie } = await workspace("gone", "deleted");
    const res = await fetchApp("/settings", cookie, formFor("gone-new", { bio: "nope" }));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("This workspace is deleted");
    expect(await rowOf(tenant.id)).toMatchObject({ handle: "gone", bio: null });
  });
});

describe("/settings scope", () => {
  it("only ever updates the signed-in creator's own workspace", async () => {
    const mine = await workspace("scope-mine");
    const theirs = await workspace("scope-theirs");
    const res = await fetchApp(
      "/settings",
      mine.cookie,
      formFor("scope-mine", { id: theirs.tenant.id, displayName: "Changed" }),
    );
    expect(res.status).toBe(200);
    expect((await rowOf(mine.tenant.id)).displayName).toBe("Changed");
    expect(await rowOf(theirs.tenant.id)).toMatchObject({
      handle: "scope-theirs",
      displayName: "Name scope-theirs",
    });
  });
});
