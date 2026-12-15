import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/client";
import { resourcePosts, resources, tenants, users } from "~/server/db/schema";
import { createResource, deleteResource } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";

const db = getDb(env.DB);
const APP = "http://app.localhost";
const X_POST = "https://x.com/shara/status/1234567890";

async function workspace() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `p-${user.id.slice(-12)}`;
  const tenant = await createTenant(
    { db, kv: env.KV },
    { ownerUserId: user.id, handle, displayName: "C" },
  );
  const cookie = (await startSession(db, user.id)).split(";")[0];
  const scope = tenantScope(tenant.id);
  const resource = await createResource(scope, db, { title: "My Guide" });
  const second = await createResource(scope, db, { title: "Other Guide" });
  return { tenantId: tenant.id, cookie, resource, second };
}

const send = (id: string, cookie: string, fields: Record<string, string>) => {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  return exports.default.fetch(`${APP}/resources/${id}`, {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: cookie },
    body,
  });
};
const add = (id: string, cookie: string, url: string) =>
  send(id, cookie, { intent: "add-post", url });
const rowsOf = (tenantId: string) =>
  db.select().from(resourcePosts).where(eq(resourcePosts.tenantId, tenantId));
const page = async (id: string, cookie: string) =>
  (await exports.default.fetch(`${APP}/resources/${id}`, { headers: { Cookie: cookie } })).text();

describe("/resources/:id post links", () => {
  it("adds a post link as its canonical URL and lists it", async () => {
    const w = await workspace();
    const res = await add(w.resource.id, w.cookie, `${X_POST}?s=20`);
    expect(res.status).toBe(200);
    const rows = await rowsOf(w.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      resourceId: w.resource.id,
      platform: "x",
      postId: "1234567890",
      url: X_POST,
    });
    expect(await page(w.resource.id, w.cookie)).toContain(X_POST);
  });

  it("rejects a link that is not a post on a known platform", async () => {
    const w = await workspace();
    for (const url of ["http://x.com/a/status/1", "https://evil.com/a/status/1", "nonsense", ""]) {
      const res = await add(w.resource.id, w.cookie, url);
      expect([url, res.status]).toEqual([url, 400]);
      expect(await res.text()).toContain("link of a post");
    }
    expect(await rowsOf(w.tenantId)).toHaveLength(0);
  });

  it("rejects the same post twice in a workspace, on any resource and in any URL shape", async () => {
    const w = await workspace();
    expect((await add(w.resource.id, w.cookie, X_POST)).status).toBe(200);
    for (const [id, url] of [
      [w.resource.id, X_POST],
      [w.second.id, "https://twitter.com/other/status/1234567890?s=1"],
    ]) {
      const res = await add(id, w.cookie, url);
      expect(res.status).toBe(409);
      expect(await res.text()).toContain("already linked");
    }
    expect(await rowsOf(w.tenantId)).toHaveLength(1);
  });

  it("allows the same post in another workspace", async () => {
    const a = await workspace();
    const b = await workspace();
    expect((await add(a.resource.id, a.cookie, X_POST)).status).toBe(200);
    expect((await add(b.resource.id, b.cookie, X_POST)).status).toBe(200);
  });

  it("removes a post link, so it can be linked again", async () => {
    const w = await workspace();
    await add(w.resource.id, w.cookie, X_POST);
    const [row] = await rowsOf(w.tenantId);
    expect(
      (await send(w.resource.id, w.cookie, { intent: "remove-post", post: row.id })).status,
    ).toBe(200);
    expect(await rowsOf(w.tenantId)).toHaveLength(0);
    expect((await add(w.second.id, w.cookie, X_POST)).status).toBe(200);
  });

  it("cannot remove another resource's or workspace's post link", async () => {
    const a = await workspace();
    const b = await workspace();
    await add(a.resource.id, a.cookie, X_POST);
    const [row] = await rowsOf(a.tenantId);
    await send(a.second.id, a.cookie, { intent: "remove-post", post: row.id });
    await send(b.resource.id, b.cookie, { intent: "remove-post", post: row.id });
    expect(await rowsOf(a.tenantId)).toHaveLength(1);
  });

  it("deletes a resource together with its post links", async () => {
    const w = await workspace();
    await add(w.resource.id, w.cookie, X_POST);
    const res = await send(w.resource.id, w.cookie, { intent: "delete" });
    expect(res.status).toBe(302);
    expect(await rowsOf(w.tenantId)).toHaveLength(0);
    expect(await db.select().from(resources).where(eq(resources.id, w.resource.id))).toHaveLength(
      0,
    );
  });

  it("deletes the resource and its post links in one step, only for the owning workspace", async () => {
    const a = await workspace();
    const b = await workspace();
    await add(a.resource.id, a.cookie, X_POST);
    expect(await deleteResource(tenantScope(b.tenantId), db, a.resource.id)).toBeUndefined();
    expect(await rowsOf(a.tenantId)).toHaveLength(1);
    const deleted = await deleteResource(tenantScope(a.tenantId), db, a.resource.id);
    expect(deleted?.id).toBe(a.resource.id);
    expect(await rowsOf(a.tenantId)).toHaveLength(0);
  });

  it("is read-only while the workspace is suspended", async () => {
    const w = await workspace();
    await db.update(tenants).set({ status: "suspended" }).where(eq(tenants.id, w.tenantId));
    expect((await add(w.resource.id, w.cookie, X_POST)).status).toBe(403);
    expect(await rowsOf(w.tenantId)).toHaveLength(0);
  });
});
