import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import { getDb } from "~/server/db/client";
import { users } from "~/server/db/schema";
import { createResource, setResourceStatus, updateResource } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant, updateTenant } from "~/server/repo/tenants";

import { handleCacheEntry } from "./handle-cache";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };

async function creator(status: "active" | "suspended" | "deleted" = "active") {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `p-${user.id.slice(-12)}`;
  const tenant = await createTenant(ctx, {
    ownerUserId: user.id,
    handle,
    displayName: `Name ${handle}`,
    status,
  });
  return { handle, tenantId: tenant.id, scope: tenantScope(tenant.id) };
}

async function resource(
  scope: ReturnType<typeof tenantScope>,
  title: string,
  opts: { publish?: boolean; sort?: number; gated?: boolean } = {},
) {
  const row = await createResource(scope, db, { title });
  if (opts.sort !== undefined || opts.gated) {
    await updateResource(scope, db, row.id, {
      ...(opts.sort !== undefined && { sort: opts.sort }),
      ...(opts.gated && { gates: [{ type: "email" as const }] }),
    });
  }
  if (opts.publish ?? true) await setResourceStatus(scope, db, row.id, "published");
  return row;
}

const visit = (handle: string, path = "/", port = "") =>
  exports.default.fetch(`http://${handle}.localhost${port}${path}`, { redirect: "manual" });

describe("<handle>.<root>/ profile", () => {
  it("shows the profile card with name, handle, bio, avatar and social links", async () => {
    const { handle, tenantId, scope } = await creator();
    const avatarKey = `tenants/${tenantId}/avatar/${"a".repeat(32)}.png`;
    await updateTenant(scope, ctx, {
      bio: "I share prompts.",
      avatarKey,
      socials: { x: "shara_k", instagram: "shara.k", tiktok: "sharatok", youtube: "sharayt" },
    });
    const res = await visit(handle);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`Name ${handle}`);
    expect(html).toContain(`@${handle}`);
    expect(html).toContain("I share prompts.");
    expect(html).toContain(`src="/_img/${avatarKey}"`);
    for (const href of [
      "https://x.com/shara_k",
      "https://instagram.com/shara.k",
      "https://tiktok.com/@sharatok",
      "https://youtube.com/@sharayt",
    ]) {
      expect(html).toContain(`href="${href}" rel="me noopener"`);
    }
  });

  it("lists only published resources, in the dashboard's order, linking to /r/:slug", async () => {
    const { handle, scope } = await creator();
    await resource(scope, "Second Guide", { sort: 2 });
    await resource(scope, "Draft Guide", { publish: false });
    await resource(scope, "First Guide", { sort: 1 });
    const older = await resource(scope, "Old Zero");
    await resource(scope, "New Zero");
    // Explicitly older, so the tie on sort is decided by created_at, not by insert speed.
    await updateResource(scope, db, older.id, {
      summary: "An older one.",
      createdAt: new Date(Date.now() - 60_000),
    });
    const html = await (await visit(handle)).text();
    expect(html).not.toContain("Draft Guide");
    const order = ["New Zero", "Old Zero", "First Guide", "Second Guide"].map((t) =>
      html.indexOf(`>${t}<`),
    );
    expect(order.every((i) => i > 0)).toBe(true);
    expect(order.slice(1).every((at, i) => at > order[i])).toBe(true);
    expect(html).toContain('href="/r/first-guide"');
    expect(html).toContain("An older one.");
  });

  it("never shows another tenant's resources", async () => {
    const mine = await creator();
    const other = await creator();
    await resource(mine.scope, "Mine Only");
    await resource(other.scope, "Theirs Only");
    const html = await (await visit(mine.handle)).text();
    expect(html).toContain("Mine Only");
    expect(html).not.toContain("Theirs Only");
  });

  it("badges gated resources as locked, and only those", async () => {
    const { handle, scope } = await creator();
    await resource(scope, "Gated One", { gated: true });
    await resource(scope, "Open One");
    const html = await (await visit(handle)).text();
    expect(html.match(/data-lock-badge/g)).toHaveLength(1);
    const badge = html.indexOf("data-lock-badge");
    expect(html.lastIndexOf(">Gated One<", badge)).toBeGreaterThan(
      html.lastIndexOf("Open One", badge),
    );
  });

  it("returns 451 'unavailable' for a suspended workspace", async () => {
    const { handle } = await creator("suspended");
    const res = await visit(handle);
    expect(res.status).toBe(451);
    expect(res.headers.get("Cache-Control")).toBeNull();
    expect(await res.text()).toContain("This page is unavailable.");
  });

  it("shows a suspension at once, even with an active cache entry", async () => {
    const { handle, scope } = await creator();
    expect((await visit(handle)).status).toBe(200);
    await handleCacheEntry(handle);
    await updateTenant(scope, ctx, { status: "suspended" });
    expect((await visit(handle)).status).toBe(451);
  });

  it("answers from the tenant's row when the cache entry is stale", async () => {
    const mine = await creator();
    const other = await creator();
    await resource(mine.scope, "Mine Only");
    await resource(other.scope, "Theirs Only");
    const stale = (ref: { id: string; status: string } | null) =>
      env.KV.put(`tenant-by-handle:${mine.handle}`, JSON.stringify({ ref }));
    const statusOf = async (path: string) => (await visit(mine.handle, path)).status;

    // The handle moved here from another tenant: never that tenant's page or resources.
    await stale({ id: other.tenantId, status: "active" });
    for (const path of ["/", "/r/theirs-only"]) {
      const res = await visit(mine.handle, path);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("Theirs Only");
    }
    // Suspended or deleted behind the cache's back.
    await stale({ id: mine.tenantId, status: "active" });
    for (const [status, code] of [
      ["suspended", 451],
      ["deleted", 404],
    ] as const) {
      await env.DB.prepare("UPDATE tenants SET status = ? WHERE id = ?")
        .bind(status, mine.tenantId)
        .run();
      expect(await statusOf("/")).toBe(code);
      expect(await statusOf("/r/mine-only")).toBe(code);
    }
    // An entry that says suspended, deleted or unknown is believed until it expires.
    await env.DB.prepare("UPDATE tenants SET status = 'active' WHERE id = ?")
      .bind(mine.tenantId)
      .run();
    await stale({ id: mine.tenantId, status: "suspended" });
    expect(await statusOf("/")).toBe(451);
    await stale({ id: mine.tenantId, status: "deleted" });
    expect(await statusOf("/")).toBe(404);
    await stale(null);
    expect(await statusOf("/")).toBe(404);
  });

  it("waits for D1 once per page, with and without a cache entry", async () => {
    const { handle, scope } = await creator();
    await resource(scope, "My Guide");
    const batch = vi.spyOn(env.DB, "batch");
    const prepare = vi.spyOn(env.DB, "prepare");
    try {
      for (const path of ["/", "/r/my-guide"]) {
        await env.KV.delete(`tenant-by-handle:${handle}`);
        for (let visits = 1; visits <= 2; visits++) {
          batch.mockClear();
          prepare.mockClear();
          expect((await visit(handle, path)).status).toBe(200);
          expect(batch).toHaveBeenCalledTimes(1);
          // Both statements went in that batch; nothing ran on its own.
          expect(prepare).toHaveBeenCalledTimes(2);
          await handleCacheEntry(handle);
        }
      }
    } finally {
      batch.mockRestore();
      prepare.mockRestore();
    }
  });

  it("returns 404 for an unknown or deleted workspace", async () => {
    const { handle } = await creator("deleted");
    const deleted = await visit(handle);
    expect(deleted.status).toBe(404);
    expect(deleted.headers.get("Cache-Control")).toBeNull();
    expect((await visit("nobody-here")).status).toBe(404);
  });

  it("sets title, description and absolute Open Graph URLs from the request origin", async () => {
    const { handle, tenantId, scope } = await creator();
    const avatarKey = `tenants/${tenantId}/avatar/${"b".repeat(32)}.webp`;
    await updateTenant(scope, ctx, { bio: "Prompts & guides.", avatarKey });
    const html = await (await visit(handle, "/", ":5173")).text();
    const origin = `http://${handle}.localhost:5173`;
    expect(html).toContain(`<title>Name ${handle} (@${handle})</title>`);
    expect(html).toContain('<meta name="description" content="Prompts &amp; guides."/>');
    expect(html).toContain(`<meta property="og:title" content="Name ${handle} (@${handle})"/>`);
    expect(html).toContain('<meta property="og:description" content="Prompts &amp; guides."/>');
    expect(html).toContain(`<meta property="og:url" content="${origin}/"/>`);
    expect(html).toContain(`<meta property="og:image" content="${origin}/_img/${avatarKey}"/>`);
    expect(html).toContain('<meta name="twitter:card" content="summary"/>');
  });

  it("is cacheable for a minute, sets no cookie and loads no third-party script", async () => {
    const { handle, scope } = await creator();
    await resource(scope, "Anything");
    const res = await exports.default.fetch(`http://${handle}.localhost/`, {
      headers: { Cookie: "theme=dark; __Host-session=whatever" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(res.headers.get("Vary")).toContain("Cookie");
    const html = await res.text();
    const srcs = [...html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(srcs.length).toBeGreaterThan(0);
    for (const src of srcs) expect(src).toMatch(/^\/(?!\/)/);
    expect(html).not.toMatch(/posthog/i);
  });
});
