import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/client";
import { users } from "~/server/db/schema";
import {
  createResource,
  setResourceBlocks,
  setResourceStatus,
  updateResource,
} from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant, updateTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const APP = "http://app.localhost";
const SECRET = "SECRET-only-after-unlock";

async function creator() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `q-${user.id.slice(-12)}`;
  const tenant = await createTenant(ctx, {
    ownerUserId: user.id,
    handle,
    displayName: `Name ${handle}`,
  });
  const cookie = (await startSession(db, user.id)).split(";")[0];
  return { handle, tenantId: tenant.id, scope: tenantScope(tenant.id), cookie };
}

const paragraph = (id: string, text: string, props: Record<string, boolean> = {}) => ({
  id,
  type: "paragraph",
  props,
  content: [{ type: "text" as const, text, styles: {} }],
  children: [],
});

async function resource(
  scope: ReturnType<typeof tenantScope>,
  title: string,
  opts: { publish?: boolean; summary?: string; coverKey?: string } = {},
) {
  const row = await createResource(scope, db, { title });
  await setResourceBlocks(
    scope,
    db,
    row.id,
    [
      paragraph("a", "Open words"),
      // A gated custom block, and a gated paragraph whose child is hidden with it.
      { id: "b", type: "prompt", props: { gated: true, text: `${SECRET} prompt` }, children: [] },
      {
        ...paragraph("c", `${SECRET} parent`, { gated: true }),
        children: [paragraph("d", SECRET)],
      },
    ],
    1,
  );
  if (opts.summary || opts.coverKey) {
    await updateResource(scope, db, row.id, { summary: opts.summary, coverKey: opts.coverKey });
  }
  if (opts.publish ?? true) await setResourceStatus(scope, db, row.id, "published");
  return row;
}

const visit = (handle: string, path: string, init: RequestInit = {}) =>
  exports.default.fetch(`http://${handle}.localhost${path}`, { redirect: "manual", ...init });

describe("<handle>.<root>/r/:slug", () => {
  it("renders title, summary, cover, open blocks and Locked in place of gated ones", async () => {
    const { handle, tenantId, scope } = await creator();
    const coverKey = `tenants/${tenantId}/cover/${"c".repeat(32)}.png`;
    await resource(scope, "My Guide", { summary: "All the steps.", coverKey });
    const res = await visit(handle, "/r/my-guide");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/<h1[^>]*>My Guide<\/h1>/);
    expect(html).toContain("All the steps.");
    expect(html).toContain(`src="/_img/${coverKey}"`);
    expect(html).toContain("Open words");
    expect(html.match(/data-locked/g)).toHaveLength(2);
    expect(html).toContain(`Name ${handle}`);
    expect(html).toContain('href="/"');
    // Not in the markup and not in the serialized loader data either.
    expect(html).not.toContain(SECRET);
    // Nor in the single-fetch data endpoint.
    expect(await (await visit(handle, "/r/my-guide.data")).text()).not.toContain(SECRET);
  });

  it("404s on a draft, an unknown slug and another tenant's slug", async () => {
    const mine = await creator();
    const other = await creator();
    await resource(mine.scope, "Draft Guide", { publish: false });
    await resource(other.scope, "Their Guide");
    const held = await resource(mine.scope, "Held Guide");
    await env.DB.prepare("UPDATE resources SET status = 'suspended' WHERE id = ?")
      .bind(held.id)
      .run();
    for (const path of ["/r/draft-guide", "/r/held-guide", "/r/nothing", "/r/their-guide"]) {
      const res = await visit(mine.handle, path);
      expect(res.status).toBe(404);
      expect(res.headers.get("Cache-Control")).toBeNull();
    }
    expect((await visit(other.handle, "/r/their-guide")).status).toBe(200);
  });

  it("404s on other hosts", async () => {
    const { cookie } = await creator();
    const app = await exports.default.fetch(`${APP}/r/my-guide`, { headers: { Cookie: cookie } });
    expect(app.status).toBe(404);
    expect((await exports.default.fetch("http://localhost/r/my-guide")).status).toBe(404);
  });

  it("returns 451 for a suspended workspace", async () => {
    const { handle, scope } = await creator();
    await resource(scope, "My Guide");
    await updateTenant(scope, ctx, { status: "suspended" });
    const res = await visit(handle, "/r/my-guide");
    expect(res.status).toBe(451);
    expect(res.headers.get("Cache-Control")).toBeNull();
  });

  it("sets absolute og:* and a large X card from the cover", async () => {
    const { handle, tenantId, scope } = await creator();
    const coverKey = `tenants/${tenantId}/cover/${"d".repeat(32)}.webp`;
    await resource(scope, "My Guide", { summary: "Steps & tips.", coverKey });
    const html = await (await visit(handle, "/r/my-guide")).text();
    const origin = `http://${handle}.localhost`;
    const title = `My Guide · Name ${handle}`;
    expect(html).toContain(`<title>${title}</title>`);
    expect(html).toContain('<meta name="description" content="Steps &amp; tips."/>');
    expect(html).toContain('<meta property="og:type" content="article"/>');
    expect(html).toContain(`<meta property="og:title" content="${title}"/>`);
    expect(html).toContain(`<meta property="og:url" content="${origin}/r/my-guide"/>`);
    expect(html).toContain(`<meta property="og:image" content="${origin}/_img/${coverKey}"/>`);
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image"/>');
  });

  it("falls back to the avatar and a small card without a cover", async () => {
    const { handle, tenantId, scope } = await creator();
    const avatarKey = `tenants/${tenantId}/avatar/${"e".repeat(32)}.png`;
    await updateTenant(scope, ctx, { avatarKey });
    await resource(scope, "My Guide");
    const html = await (await visit(handle, "/r/my-guide")).text();
    expect(html).toContain(`A resource from Name ${handle} on Zippitry.`);
    expect(html).toContain(
      `<meta property="og:image" content="http://${handle}.localhost/_img/${avatarKey}"/>`,
    );
    expect(html).toContain('<meta name="twitter:card" content="summary"/>');
  });

  it("is cacheable for a minute, sets no cookie and loads no third-party script", async () => {
    const { handle, scope } = await creator();
    await resource(scope, "My Guide");
    const res = await visit(handle, "/r/my-guide", {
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

const preview = (id: string, cookie?: string) =>
  exports.default.fetch(`${APP}/resources/${id}/preview`, {
    redirect: "manual",
    headers: cookie ? { Cookie: cookie } : {},
  });

describe("app.<root>/resources/:id/preview", () => {
  it("is linked from the editor and needs a signed-in creator", async () => {
    const { scope, cookie } = await creator();
    const row = await resource(scope, "My Guide", { publish: false });
    const editor = await exports.default.fetch(`${APP}/resources/${row.id}`, {
      headers: { Cookie: cookie },
    });
    expect(await editor.text()).toContain(`href="/resources/${row.id}/preview"`);
    const res = await preview(row.id);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toMatch(/^\/login/);
  });

  it("shows the owner a draft, marked not public, never cached, gated blocks cut", async () => {
    const { handle, scope, cookie } = await creator();
    const row = await resource(scope, "Draft Guide", { publish: false });
    const res = await preview(row.id, cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const html = await res.text();
    expect(html).toMatch(/<h1[^>]*>Draft Guide<\/h1>/);
    expect(html).toContain("Preview — not public");
    expect(html).toContain('<meta name="robots" content="noindex"/>');
    expect(html).toContain(`href="http://${handle}.localhost/"`);
    expect(html).toContain("Open words");
    expect(html).not.toContain(SECRET);
  });

  it("404s on another tenant's resource and on creator hosts", async () => {
    const mine = await creator();
    const other = await creator();
    const theirs = await resource(other.scope, "Their Guide");
    expect((await preview(theirs.id, mine.cookie)).status).toBe(404);
    const res = await visit(other.handle, `/resources/${theirs.id}/preview`);
    expect(res.status).toBe(404);
  });
});
