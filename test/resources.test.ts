import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { slugCandidate, slugify } from "~/lib/slug";
import { getDb } from "~/server/db/client";
import { uuidv7 } from "~/server/db/ids";
import {
  RESOURCE_STATUSES,
  resourceInsertSchema,
  resources,
  resourceUpdateSchema,
  tenants,
  users,
} from "~/server/db/schema";
import { tenantScope } from "~/server/repo/scope";
import { createResource, listResources } from "~/server/repo/resources";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const APP = "http://app.localhost";

async function workspace() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `c-${user.id.slice(-12)}`;
  const tenant = await createTenant(ctx, { ownerUserId: user.id, handle, displayName: "C" });
  const cookie = (await startSession(db, user.id)).split(";")[0];
  return { scope: tenantScope(tenant.id), tenantId: tenant.id, cookie };
}

function fetchApp(path: string, cookie?: string, form?: Record<string, string>, host = APP) {
  return exports.default.fetch(`${host}${path}`, {
    redirect: "manual",
    headers: new Headers(cookie ? { Cookie: cookie } : {}),
    ...(form && { method: "POST", body: new URLSearchParams(form) }),
  });
}

describe("slugify", () => {
  it("makes kebab-case ASCII from the title", () => {
    expect(slugify("Hello, World!")).toBe("hello-world");
    expect(slugify("  Crème Brûlée -- 101  ")).toBe("creme-brulee-101");
    expect(slugify("My_Prompt.Pack")).toBe("my-prompt-pack");
  });

  it("falls back to 'resource' when nothing is left", () => {
    expect(slugify("")).toBe("resource");
    expect(slugify("!!!")).toBe("resource");
    expect(slugify("日本語")).toBe("resource");
  });

  it("keeps slugs and suffixed candidates within 60 characters without edge hyphens", () => {
    const long = slugify(`${"a".repeat(59)} b c`);
    expect(long).toBe("a".repeat(59));
    expect(slugify("a".repeat(80))).toHaveLength(60);
    expect(slugCandidate("abc", 1)).toBe("abc");
    expect(slugCandidate("abc", 3)).toBe("abc-3");
    const base = `${"a".repeat(57)}-bc`;
    expect(slugCandidate(base, 2)).toBe(`${"a".repeat(57)}-2`);
    expect(slugCandidate(base, 12)).toBe(`${"a".repeat(57)}-12`);
  });
});

describe("createResource", () => {
  it("creates a draft and appends -2, -3 on slug collisions within the tenant only", async () => {
    const a = await workspace();
    const b = await workspace();
    const first = await createResource(a.scope, db, { title: "Prompt Pack" });
    expect(first).toMatchObject({
      tenantId: a.tenantId,
      slug: "prompt-pack",
      title: "Prompt Pack",
      status: "draft",
      blocks: [],
      gates: [],
      featured: false,
      sort: 0,
    });
    expect((await createResource(a.scope, db, { title: "prompt pack!" })).slug).toBe(
      "prompt-pack-2",
    );
    expect((await createResource(a.scope, db, { title: "Prompt-Pack" })).slug).toBe(
      "prompt-pack-3",
    );
    expect((await createResource(b.scope, db, { title: "Prompt Pack" })).slug).toBe("prompt-pack");
  });

  it("keeps suffixed slugs of long titles within 60 characters", async () => {
    const { scope } = await workspace();
    const title = "x".repeat(100);
    const slugs = [];
    for (let i = 0; i < 3; i++) slugs.push((await createResource(scope, db, { title })).slug);
    expect(slugs).toEqual(["x".repeat(60), `${"x".repeat(58)}-2`, `${"x".repeat(58)}-3`]);
  });

  it("gives racing creates distinct slugs", async () => {
    const { scope } = await workspace();
    const rows = await Promise.all(
      Array.from({ length: 4 }, () => createResource(scope, db, { title: "Same" })),
    );
    expect(new Set(rows.map((r) => r.slug))).toEqual(
      new Set(["same", "same-2", "same-3", "same-4"]),
    );
  });

  it("rejects an empty or too long title", async () => {
    const { scope } = await workspace();
    await expect(createResource(scope, db, { title: "  " })).rejects.toThrow(/too_small/);
    await expect(createResource(scope, db, { title: "t".repeat(121) })).rejects.toThrow(/too_big/);
    await expect(createResource(scope, db, { title: "\u200b\u202e " })).rejects.toThrow(
      /too_small/,
    );
    const row = await createResource(scope, db, { title: " Pro\u200bmpt\u0007 " });
    expect(row).toMatchObject({ title: "Prompt", slug: "prompt" });
  });
});

describe("listResources", () => {
  it("lists only the scope's resources, by sort then newest first", async () => {
    const a = await workspace();
    const b = await workspace();
    const older = await createResource(a.scope, db, { title: "Older" });
    await createResource(a.scope, db, { title: "Newer" });
    const pinned = await createResource(a.scope, db, { title: "Pinned" });
    await createResource(b.scope, db, { title: "Other tenant" });
    await db.update(resources).set({ sort: -1 }).where(eq(resources.id, pinned.id));
    await db
      .update(resources)
      .set({ createdAt: new Date(Date.now() - 60_000) })
      .where(eq(resources.id, older.id));

    expect((await listResources(a.scope, db)).map((r) => r.title)).toEqual([
      "Pinned",
      "Newer",
      "Older",
    ]);
    expect(await listResources(b.scope, db)).toEqual([
      expect.objectContaining({ title: "Other tenant", status: "draft" }),
    ]);
  });
});

// A raw insert that skips the ORM, returning "ok" or the D1 error.
const insert = async (tenantId: string, slug: string, status?: string) => {
  try {
    await env.DB.prepare(
      `INSERT INTO resources (id, tenant_id, slug, title${status ? ", status" : ""}) VALUES (?, ?, ?, 'T'${status ? ", ?" : ""})`,
    )
      .bind(uuidv7(), tenantId, slug, ...(status ? [status] : []))
      .run();
    return "ok";
  } catch (error) {
    return String(error instanceof Error && error.cause instanceof Error ? error.cause : error);
  }
};

const emails = (n: number) => Array.from({ length: n }, () => ({ type: "email" }));

describe("resources table rules", () => {
  it("accepts each status, rejects others, and keeps slugs unique per tenant", async () => {
    const { tenantId } = await workspace();
    const other = await workspace();
    for (const status of RESOURCE_STATUSES)
      expect(await insert(tenantId, status, status)).toBe("ok");
    expect(await insert(tenantId, "bad", "archived")).toContain(
      "CHECK constraint failed: resources_status",
    );
    expect(await insert(tenantId, "draft")).toContain("UNIQUE constraint failed");
    expect(await insert(other.tenantId, "draft")).toBe("ok");
    const [row] = await db.select().from(resources).where(eq(resources.slug, "published"));
    expect(row).toMatchObject({ blocks: [], gates: [], featured: false, sort: 0 });
    expect(row.createdAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it("accepts only kebab-case slugs of at most 60 characters", () => {
    const base = { tenantId: "t", title: "T" };
    for (const ok of ["a", "my-guide-2", "x".repeat(60)]) {
      expect(resourceInsertSchema.safeParse({ ...base, slug: ok }).success).toBe(true);
      expect(resourceUpdateSchema.safeParse({ slug: ok }).success).toBe(true);
    }
    for (const bad of ["", "-a", "a-", "a--b", "My-Guide", "a_b", "a b", "x".repeat(61)]) {
      expect(resourceInsertSchema.safeParse({ ...base, slug: bad }).success).toBe(false);
      expect(resourceUpdateSchema.safeParse({ slug: bad }).success).toBe(false);
    }
  });

  it("validates gates and blocks JSON on write", () => {
    const base = { tenantId: "t", slug: "s", title: "T" };
    const gates = [
      { type: "follow", platform: "x", handle: "itsshara_ai" },
      { type: "like", platform: "instagram", url: "https://instagram.com/reel/abc" },
      { type: "email" },
      { type: "follow", platform: "youtube", channelId: "UCabcdefghijklmnopqrstuv" },
    ];
    expect(resourceInsertSchema.parse({ ...base, gates }).gates).toEqual(gates);
    for (const bad of [
      [{ type: "follow", platform: "x", handle: "@shara" }],
      [{ type: "follow", platform: "youtube", handle: "shara" }],
      [{ type: "like", platform: "x", url: "javascript:alert(1)" }],
      [{ type: "like", platform: "x", url: "https://instagram.com/p/abc" }],
      [{ type: "like", platform: "youtube", url: "https://youtube.com.evil.example/watch" }],
      [{ type: "like", platform: "x", url: "https://x.com:8443/a/status/1" }],
      [{ type: "like", platform: "x", url: "https://user:pw@x.com/a/status/1" }],
      [{ type: "like", platform: "x", url: "https://user@x.com/a/status/1" }],
      [{ type: "email", extra: true }],
      [{ type: "verify" }],
    ]) {
      expect(resourceInsertSchema.safeParse({ ...base, gates: bad }).success).toBe(false);
    }
    expect(resourceInsertSchema.safeParse({ ...base, gates: emails(10) }).success).toBe(true);
    expect(resourceInsertSchema.safeParse({ ...base, gates: emails(11) }).success).toBe(false);
    const paragraph = { id: "b1", type: "paragraph", props: {}, content: [], children: [] };
    expect(resourceUpdateSchema.safeParse({ blocks: [paragraph] }).success).toBe(true);
    expect(resourceUpdateSchema.safeParse({ blocks: [{ type: "paragraph" }] }).success).toBe(false);
    expect(resourceUpdateSchema.safeParse({ blocks: ["text"] }).success).toBe(false);
    expect(resourceUpdateSchema.safeParse({ status: "archived" }).success).toBe(false);
  });
});

describe("dashboard resources", () => {
  it("shows the empty state, creates from the form and lists with a status pill", async () => {
    const { cookie, scope } = await workspace();
    const empty = await (await fetchApp("/", cookie)).text();
    expect(empty).toContain("No resources yet.");

    const res = await fetchApp("/?index", cookie, { title: "  My Guide  " });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");
    expect(await listResources(scope, db)).toEqual([
      expect.objectContaining({ title: "My Guide", slug: "my-guide", status: "draft" }),
    ]);

    const html = await (await fetchApp("/", cookie)).text();
    expect(html).not.toContain("No resources yet.");
    expect(html).toContain("My Guide");
    expect(html).toMatch(/<span class="[^"]*rounded-full[^"]*">draft<\/span>/);
  });

  it("rejects an empty or too long title inline, creating nothing", async () => {
    const { cookie, scope } = await workspace();
    for (const [title, message] of [
      ["   ", "Enter a title."],
      ["t".repeat(121), "Use at most 120 characters."],
    ]) {
      const res = await fetchApp("/?index", cookie, { title });
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toContain(message);
      expect(html).toContain('aria-invalid="true"');
    }
    expect(await listResources(scope, db)).toEqual([]);
  });

  it("rejects a title of only invisible characters", async () => {
    const { cookie, scope } = await workspace();
    const res = await fetchApp("/?index", cookie, { title: "\u200b" });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Enter a title.");
    expect(await listResources(scope, db)).toEqual([]);
  });

  it("refuses to create in a workspace that is not active", async () => {
    for (const status of ["suspended", "deleted"] as const) {
      const { cookie, scope, tenantId } = await workspace();
      await db.update(tenants).set({ status }).where(eq(tenants.id, tenantId));
      const res = await fetchApp("/?index", cookie, { title: "Guide" });
      expect(res.status).toBe(403);
      expect(await res.text()).toContain(
        `This workspace is ${status}, so resources cannot be created.`,
      );
      expect(await listResources(scope, db)).toEqual([]);
    }
  });

  it("needs a signed-in creator and the dashboard host", async () => {
    const signedOut = await fetchApp("/?index", undefined, { title: "X" });
    expect(signedOut.status).toBe(302);
    expect(signedOut.headers.get("Location")).toMatch(/^\/login/);
    const { cookie } = await workspace();
    expect((await fetchApp("/?index", cookie, { title: "X" }, "http://localhost")).status).toBe(
      404,
    );
  });
});
