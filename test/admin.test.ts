import { env, exports } from "cloudflare:workers";
import { desc, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { unlocksToday } from "~/server/admin";
import { getDb } from "~/server/db/client";
import {
  adminAudit,
  fileDeletions,
  files,
  reports,
  resourcePosts,
  resources,
  tenants,
  users,
} from "~/server/db/schema";
import { EVENTS_TIMEOUT_MS, queryEvents, sqlString, sqlTime } from "~/server/events-query";
import { closeReport, setResourceSuspended, setTenantSuspended } from "~/server/repo/admin";
import { saveReport } from "~/server/repo/reports";
import { addResourcePost } from "~/server/repo/resource-posts";
import { createResource, deleteResource, setResourceStatus } from "~/server/repo/resources";
import { PLATFORM_SCOPE, tenantScope } from "~/server/repo/scope";
import { createTenant, findTenantByHandle } from "~/server/repo/tenants";
import { startSession } from "~/server/session";

import { handleCacheEntry } from "./handle-cache";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const APP = "http://app.localhost";

const analytics = env as {
  ANALYTICS_ACCOUNT_ID?: string;
  ANALYTICS_API_TOKEN?: string;
};
afterEach(() => {
  vi.restoreAllMocks();
  delete analytics.ANALYTICS_ACCOUNT_ID;
  delete analytics.ANALYTICS_API_TOKEN;
});

const cookieFor = async (userId: string) => (await startSession(db, userId)).split(";")[0];

// An admin without a workspace.
async function admin() {
  const [user] = await db
    .insert(users)
    .values({ name: "Ada Admin", platformRole: "admin" })
    .returning();
  return { id: user.id, cookie: await cookieFor(user.id) };
}

async function creator() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `a-${user.id.slice(-12)}`;
  const tenant = await createTenant(ctx, { ownerUserId: user.id, handle, displayName: "Name" });
  const scope = tenantScope(tenant.id);
  const resource = await createResource(scope, db, { title: "Guide" });
  await setResourceStatus(scope, db, resource.id, "published");
  return {
    handle,
    scope,
    tenantId: tenant.id,
    resourceId: resource.id,
    cookie: await cookieFor(user.id),
  };
}
type Creator = Awaited<ReturnType<typeof creator>>;

async function report(c: Creator, resourceId: string | null, details: string | null = null) {
  await saveReport(c.scope, db, { resourceId, reason: "malware", details });
  const [row] = await db
    .select()
    .from(reports)
    .where(eq(reports.tenantId, c.tenantId))
    .orderBy(desc(reports.id))
    .limit(1);
  return row.id;
}

const get = (path: string, cookie = "", origin = APP) =>
  exports.default.fetch(`${origin}${path}`, { redirect: "manual", headers: { Cookie: cookie } });
const post = (path: string, cookie: string, fields: Record<string, string>, origin = APP) =>
  exports.default.fetch(`${origin}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: cookie },
    body: new URLSearchParams(fields),
  });

const statusOf = async (id: string) =>
  (
    await db
      .select({ status: resources.status, from: resources.suspendedFrom })
      .from(resources)
      .where(eq(resources.id, id))
  )[0];
const setResourceStatusRaw = (id: string, status: "draft" | "published" | "suspended") =>
  db.update(resources).set({ status }).where(eq(resources.id, id));
const tenantStatus = async (id: string) =>
  (await db.select({ s: tenants.status }).from(tenants).where(eq(tenants.id, id)))[0].s;
const reportStatus = async (id: string) =>
  (await db.select({ s: reports.status }).from(reports).where(eq(reports.id, id)))[0].s;
const auditOf = (targetId: string) =>
  db.select().from(adminAudit).where(eq(adminAudit.targetId, targetId)).orderBy(adminAudit.id);

// The reports on a page, and one of its counts.
const idsIn = (html: string) =>
  [...html.matchAll(/name="report" value="([^"]+)"/g)].map((m) => m[1]);
const stat = (html: string, label: string) =>
  new RegExp(`${label}</dt><dd[^>]*>([^<]*)<`).exec(html)?.[1];
const configure = () => {
  analytics.ANALYTICS_ACCOUNT_ID = "account";
  analytics.ANALYTICS_API_TOKEN = "analytics-token";
};

describe("access to /admin", () => {
  it.each(["/admin", "/admin/suspended"])(
    "%s is a 404 for everyone but an admin",
    async (path) => {
      const c = await creator();
      const a = await admin();
      const fields = { intent: "suspend-tenant", tenant: c.tenantId };
      const unknown = await get("/no-such-page", c.cookie);
      for (const cookie of ["", c.cookie]) {
        const res = await get(path, cookie);
        expect(res.status).toBe(404);
        expect(res.headers.get("Location")).toBeNull();
        expect(res.headers.get("Cache-Control")).toBe(unknown.headers.get("Cache-Control"));
        expect(await res.text()).toContain("The requested page could not be found.");
        expect((await get(`${path}.data`, cookie)).status).toBe(404);
        expect((await post(path, cookie, fields)).status).toBe(404);
      }
      // Only on app.<root>, whatever the cookie.
      for (const origin of ["http://localhost", `http://${c.handle}.localhost`]) {
        expect((await get(path, a.cookie, origin)).status).toBe(404);
        expect((await post(path, a.cookie, fields, origin)).status).toBe(404);
      }
      expect(await tenantStatus(c.tenantId)).toBe("active");
      expect(await auditOf(c.tenantId)).toEqual([]);

      const res = await get(path, a.cookie);
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      // Long: the file's first request also loads the server build.
    },
    20_000,
  );

  it("ends as soon as the role is taken away", async () => {
    const a = await admin();
    await db.update(users).set({ platformRole: null }).where(eq(users.id, a.id));
    expect((await get("/admin", a.cookie)).status).toBe(404);
  });
});

describe("the reports list", () => {
  it("shows each report's page, resource, reason and details as text", async () => {
    const a = await admin();
    const c = await creator();
    const gone = await createResource(c.scope, db, { title: "Gone thing" });
    await report(c, c.resourceId, '<script>alert("x")</script> https://evil.example');
    await report(c, gone.id);
    await report(c, null);
    await deleteResource(c.scope, db, gone.id);

    const html = (await (await get("/admin", a.cookie)).text()).replaceAll("<!-- -->", "");
    expect(html).toContain(`href="http://${c.handle}.localhost/"`);
    expect(html).toContain(`href="http://${c.handle}.localhost/r/guide"`);
    expect(html).toContain("Malware or a harmful file");
    expect(html).toContain("Gone thing (deleted)");
    expect(html).toContain("Whole page");
    expect(html).toContain("&lt;script&gt;alert(");
    expect(html).not.toContain("<script>alert(");
    expect(html).not.toContain('href="https://evil.example');
  });

  it("filters by status and pages through every report once, newest first", async () => {
    const a = await admin();
    const c = await creator();
    await db.delete(reports);
    // Newest first.
    const ids = Array.from(
      { length: 60 },
      (_, i) => `00000000-0000-7000-8000-${String(59 - i).padStart(12, "0")}`,
    );
    for (let i = 0; i < ids.length; i += 20) {
      await db.insert(reports).values(
        ids.slice(i, i + 20).map((id) => ({
          id,
          tenantId: c.tenantId,
          reason: "spam" as const,
          status: "dismissed" as const,
        })),
      );
    }
    const open = await report(c, null);

    expect(idsIn(await (await get("/admin", a.cookie)).text())).toEqual([open]);
    expect(idsIn(await (await get("/admin?status=nope", a.cookie)).text())).toEqual([open]);
    const first = await (await get("/admin?status=dismissed", a.cookie)).text();
    const older = /href="([^"]*before=[^"]*)"[^>]*>Older</.exec(first)?.[1];
    const second = await (await get(older!.replaceAll("&amp;", "&"), a.cookie)).text();
    expect(second).not.toContain(">Older<");
    expect(idsIn(first)).toHaveLength(50);
    expect([...idsIn(first), ...idsIn(second)]).toEqual(ids);
  });
});

describe("suspending and restoring a workspace", () => {
  it("takes the site down at once, marks the report and is audited; restore undoes it", async () => {
    const a = await admin();
    const c = await creator();
    const other = await creator();
    const about = await report(c, c.resourceId);
    const second = await report(c, null);
    const site = `http://${c.handle}.localhost`;
    // Caches the handle as active.
    expect((await get("/", "", site)).status).toBe(200);
    await handleCacheEntry(c.handle);

    const res = await post("/admin", a.cookie, {
      intent: "suspend-tenant",
      tenant: c.tenantId,
      report: about,
      note: "  Phishing\r\nkit ",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Workspace suspended.");
    expect((await get("/", "", site)).status).toBe(451);
    expect(await findTenantByHandle(ctx, c.handle)).toMatchObject({ status: "suspended" });
    expect(await handleCacheEntry(c.handle)).toMatchObject({ ref: { status: "suspended" } });
    expect(await reportStatus(about)).toBe("actioned");
    expect(await reportStatus(second)).toBe("open");
    expect(await tenantStatus(other.tenantId)).toBe("active");

    const list = await (await get("/admin/suspended", a.cookie)).text();
    expect(list).toContain(c.handle);
    expect(list).not.toContain(other.handle);
    const restored = await post("/admin/suspended", a.cookie, {
      intent: "restore-tenant",
      tenant: c.tenantId,
    });
    expect(restored.status).toBe(200);
    expect((await get("/", "", site)).status).toBe(200);
    expect(await reportStatus(about)).toBe("actioned");
    expect(await auditOf(c.tenantId)).toMatchObject([
      { adminUserId: a.id, action: "suspend", targetType: "tenant", note: "Phishing\nkit" },
      { adminUserId: a.id, action: "restore", targetType: "tenant", note: null },
    ]);
    const page = (await (await get("/admin", a.cookie)).text()).replaceAll("<!-- -->", "");
    expect(page).toContain(`Ada Admin suspended workspace ${c.handle}`);
    expect(page).toContain(`Ada Admin restored workspace ${c.handle}`);
  });

  it("never touches a deleted workspace", async () => {
    const a = await admin();
    const c = await creator();
    await db.update(tenants).set({ status: "deleted" }).where(eq(tenants.id, c.tenantId));
    for (const intent of ["suspend-tenant", "restore-tenant"]) {
      expect((await post("/admin", a.cookie, { intent, tenant: c.tenantId })).status).toBe(409);
    }
    expect(await tenantStatus(c.tenantId)).toBe("deleted");
    expect(await auditOf(c.tenantId)).toEqual([]);
  });
});

describe("suspending and restoring a resource", () => {
  it.each(["draft", "published"] as const)("returns a %s one to its status", async (status) => {
    const a = await admin();
    const c = await creator();
    await setResourceStatus(c.scope, db, c.resourceId, status);
    const about = await report(c, c.resourceId);
    const path = `http://${c.handle}.localhost/r/guide`;

    await post("/admin", a.cookie, {
      intent: "suspend-resource",
      resource: c.resourceId,
      report: about,
    });
    expect(await statusOf(c.resourceId)).toEqual({ status: "suspended", from: status });
    expect(await reportStatus(about)).toBe("actioned");
    expect((await get("", "", path)).status).toBe(404);
    const list = (await (await get("/admin/suspended?kind=resource", a.cookie)).text()).replaceAll(
      "<!-- -->",
      "",
    );
    expect(list).toContain(c.handle);
    expect(list).toContain(`Guide (was ${status})`);

    await post("/admin/suspended", a.cookie, {
      intent: "restore-resource",
      resource: c.resourceId,
    });
    expect(await statusOf(c.resourceId)).toEqual({ status, from: null });
    expect((await get("", "", path)).status).toBe(status === "published" ? 200 : 404);
    expect((await auditOf(c.resourceId)).map((r) => [r.action, r.targetType])).toEqual([
      ["suspend", "resource"],
      ["restore", "resource"],
    ]);
  });

  it("restores one suspended without a saved status as a draft", async () => {
    const a = await admin();
    const c = await creator();
    await db.update(resources).set({ status: "suspended" }).where(eq(resources.id, c.resourceId));
    const by = { adminUserId: a.id, note: null };
    const restore = { ...by, resourceId: c.resourceId, suspend: false };
    expect(await setResourceSuspended(PLATFORM_SCOPE, db, restore)).toBe(true);
    expect(await statusOf(c.resourceId)).toEqual({ status: "draft", from: null });
  });

  it("cannot be lifted by its creator: not by publishing, saving or deleting it", async () => {
    const a = await admin();
    const c = await creator();
    await addResourcePost(c.scope, db, c.resourceId, {
      platform: "x",
      postId: c.resourceId.replace(/\D/g, ""),
      url: "https://x.com/i/status/1",
    });
    const about = await report(c, c.resourceId);
    await setResourceSuspended(PLATFORM_SCOPE, db, {
      adminUserId: a.id,
      note: null,
      resourceId: c.resourceId,
      suspend: true,
    });
    const suspended = { status: "suspended", from: "published" };
    const path = `/resources/${c.resourceId}`;
    for (const intent of ["publish", "unpublish", "delete"]) {
      const res = await post(path, c.cookie, { intent });
      expect(res.status).toBe(409);
      expect(await res.text()).toContain("This resource is suspended by Zippitry");
      expect(await statusOf(c.resourceId)).toEqual(suspended);
    }
    const save = { intent: "save", title: "T", summary: "", slug: "guide", sort: "0" };
    const extra = { status: "published", suspendedFrom: "published" };
    expect((await post(path, c.cookie, { ...save, ...extra })).status).toBe(200);
    expect(await statusOf(c.resourceId)).toEqual(suspended);
    expect(await (await get(path, c.cookie)).text()).not.toContain("Delete this resource");

    // Suspended after the page's own check: nothing of the resource is deleted or detached.
    expect(await deleteResource(c.scope, db, c.resourceId)).toBeUndefined();
    expect(await db.select().from(reports).where(eq(reports.id, about))).toMatchObject([
      { resourceId: c.resourceId, resourceTitle: null },
    ]);
    expect(
      await db.select().from(resourcePosts).where(eq(resourcePosts.resourceId, c.resourceId)),
    ).toHaveLength(1);
  });
});

describe("creator edits racing or following a suspension", () => {
  it("keeps the files when the suspension lands between the page's read and the delete", async () => {
    const c = await creator();
    const fileId = crypto.randomUUID();
    await db.insert(files).values({
      id: fileId,
      tenantId: c.tenantId,
      resourceId: c.resourceId,
      objectKey: `tenants/${c.tenantId}/files/${fileId}/a.txt`,
      name: "a.txt",
      size: 5,
      mime: "text/plain",
      status: "ready",
      // Past the grace period, so a queued deletion would also delete the object.
      createdAt: new Date(0),
    });
    const key = `tenants/${c.tenantId}/files/${fileId}/a.txt`;
    await env.TRIAL_BUCKET.put(key, "bytes");
    const batch = env.DB.batch.bind(env.DB);
    const raced = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
      await env.DB.prepare("UPDATE resources SET status = 'suspended' WHERE id = ?")
        .bind(c.resourceId)
        .run();
      return batch(statements);
    });
    const res = await post(`/resources/${c.resourceId}`, c.cookie, { intent: "delete" });
    expect(raced).toHaveBeenCalled();
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("This resource is suspended by Zippitry");
    expect(await db.select().from(files).where(eq(files.id, fileId))).toHaveLength(1);
    expect(await env.TRIAL_BUCKET.head(key)).not.toBeNull();
    expect(
      await db.select().from(fileDeletions).where(eq(fileDeletions.tenantId, c.tenantId)),
    ).toEqual([]);

    // Once restored, the same delete takes the file with it.
    await setResourceStatusRaw(c.resourceId, "draft");
    const gone = await post(`/resources/${c.resourceId}`, c.cookie, { intent: "delete" });
    expect(gone.status).toBe(302);
    expect(await db.select().from(files).where(eq(files.id, fileId))).toEqual([]);
    expect(await env.TRIAL_BUCKET.head(key)).toBeNull();
  });

  it("refuses a new slug while suspended, and allows it again after", async () => {
    const c = await creator();
    const path = `/resources/${c.resourceId}`;
    const fields = { intent: "save", title: "New title", summary: "", slug: "moved", sort: "0" };
    const saved = async () =>
      (await db.select().from(resources).where(eq(resources.id, c.resourceId)))[0];
    await setResourceStatusRaw(c.resourceId, "suspended");
    const res = await post(path, c.cookie, fields);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("The slug cannot be changed while this is suspended.");
    expect(await saved()).toMatchObject({ slug: "guide", title: "Guide" });
    // Other edits stay possible, so the creator can fix what was reported.
    expect((await post(path, c.cookie, { ...fields, slug: "guide" })).status).toBe(200);
    expect(await saved()).toMatchObject({ slug: "guide", title: "New title" });

    await setResourceStatusRaw(c.resourceId, "published");
    expect((await post(path, c.cookie, fields)).status).toBe(200);
    expect(await saved()).toMatchObject({ slug: "moved" });
  });
});

describe("closing a report", () => {
  it.each(["suspend-tenant", "suspend-resource"])(
    "%s from a dismissed report makes it actioned",
    async (intent) => {
      const a = await admin();
      const c = await creator();
      const about = await report(c, c.resourceId);
      const fields = { report: about, tenant: c.tenantId, resource: c.resourceId };
      await post("/admin", a.cookie, { ...fields, intent: "dismiss" });
      expect(await reportStatus(about)).toBe("dismissed");
      expect((await post("/admin", a.cookie, { ...fields, intent })).status).toBe(200);
      expect(await reportStatus(about)).toBe("actioned");
    },
  );

  it.each([
    ["dismiss", "dismissed", "dismiss"],
    ["mark-actioned", "actioned", "mark_actioned"],
  ])("%s closes only that report, once", async (intent, status, action) => {
    const a = await admin();
    const c = await creator();
    const first = await report(c, c.resourceId);
    const second = await report(c, c.resourceId);
    const fields = { intent, report: first, tenant: c.tenantId, resource: c.resourceId };
    expect((await post("/admin", a.cookie, fields)).status).toBe(200);
    const again = await post("/admin", a.cookie, fields);
    expect(again.status).toBe(409);
    expect(await again.text()).toContain("Nothing changed");
    expect(await reportStatus(first)).toBe(status);
    expect(await reportStatus(second)).toBe("open");
    expect(await statusOf(c.resourceId)).toEqual({ status: "published", from: null });
    expect(await auditOf(first)).toMatchObject([{ action, targetType: "report" }]);
  });
});

describe("racing and malformed admin actions", () => {
  it("applies one of several simultaneous suspensions, keeping the earlier status", async () => {
    const [a, b] = [await admin(), await admin()];
    const c = await creator();
    const post2 = (intent: string) =>
      Promise.all(
        [a, b, a, b].map(({ cookie }) =>
          post("/admin", cookie, { intent, tenant: c.tenantId, resource: c.resourceId }),
        ),
      );
    for (const intent of ["suspend-resource", "suspend-tenant"]) {
      const statuses = (await post2(intent)).map((r) => r.status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      expect(statuses.filter((s) => s === 409)).toHaveLength(3);
    }
    expect(await statusOf(c.resourceId)).toEqual({ status: "suspended", from: "published" });
    expect(await auditOf(c.resourceId)).toHaveLength(1);
    expect(await auditOf(c.tenantId)).toHaveLength(1);
  });

  it("leaves a report open when its suspension changed nothing, or it is about another", async () => {
    const a = await admin();
    const c = await creator();
    const other = await creator();
    const theirs = await report(other, other.resourceId);
    const by = { adminUserId: a.id, note: null, suspend: true };
    const { resourceId, tenantId } = c;
    await setResourceSuspended(PLATFORM_SCOPE, db, { ...by, resourceId, reportId: theirs });
    await setTenantSuspended(PLATFORM_SCOPE, ctx, { ...by, tenantId, reportId: theirs });
    expect(await reportStatus(theirs)).toBe("open");

    const late = await report(c, resourceId);
    for (const change of [
      setResourceSuspended(PLATFORM_SCOPE, db, { ...by, resourceId, reportId: late }),
      setTenantSuspended(PLATFORM_SCOPE, ctx, { ...by, tenantId, reportId: late }),
    ]) {
      expect(await change).toBe(false);
    }
    expect(await reportStatus(late)).toBe("open");
    // The page offers to close it as acted on.
    expect(await (await get("/admin", a.cookie)).text()).toContain("Mark as actioned");
  });

  it("rolls the change back when its audit row cannot be written", async () => {
    const c = await creator();
    const reportId = await report(c, c.resourceId);
    // No such user, so the audit row breaks its foreign key.
    const by = { adminUserId: "nobody", note: null };
    const { tenantId, resourceId } = c;
    for (const change of [
      setTenantSuspended(PLATFORM_SCOPE, ctx, { ...by, tenantId, suspend: true }),
      setResourceSuspended(PLATFORM_SCOPE, db, { ...by, resourceId, suspend: true }),
      closeReport(PLATFORM_SCOPE, db, { ...by, reportId, status: "dismissed" }),
    ]) {
      await expect(change).rejects.toThrow("FOREIGN KEY constraint failed");
    }
    expect(await tenantStatus(tenantId)).toBe("active");
    expect(await statusOf(resourceId)).toEqual({ status: "published", from: null });
    expect(await reportStatus(reportId)).toBe("open");
  });

  it("refuses a tenant's scope", async () => {
    const c = await creator();
    const change = { adminUserId: "x", note: null, tenantId: c.tenantId, suspend: true };
    // @ts-expect-error -- only PLATFORM_SCOPE
    await expect(setTenantSuspended(c.scope, ctx, change)).rejects.toThrow("PLATFORM_SCOPE");
  });

  it("answers 400 to an unknown intent, a missing id or a long note, and changes nothing", async () => {
    const a = await admin();
    const c = await creator();
    for (const fields of [
      { intent: "delete-tenant", tenant: c.tenantId },
      { tenant: c.tenantId },
      { intent: "suspend-tenant" },
      { intent: "suspend-tenant", tenant: c.tenantId, note: "x".repeat(501) },
    ] as Record<string, string>[]) {
      expect((await post("/admin", a.cookie, fields)).status).toBe(400);
    }
    expect(await tenantStatus(c.tenantId)).toBe("active");
    expect(await auditOf(c.tenantId)).toEqual([]);
  });
});

describe("counts", () => {
  it("counts workspaces and resources, without deleted workspaces", async () => {
    const a = await admin();
    const read = async () => {
      const html = await (await get("/admin", a.cookie)).text();
      return [stat(html, "Workspaces"), stat(html, "Resources")].map(Number);
    };
    const [workspaces, all] = await read();
    const c = await creator();
    await creator();
    await db.update(tenants).set({ status: "deleted" }).where(eq(tenants.id, c.tenantId));
    expect(await read()).toEqual([workspaces + 1, all + 2]);
  });

  it("reads today's unlocks, from midnight UTC, weighted by sampling", async () => {
    configure();
    const a = await admin();
    const sent = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ data: [{ unlocks: "1234" }] }));
    const html = await (await get("/admin", a.cookie)).text();
    expect(stat(html, "Unlocks today \\(UTC\\)")).toBe("1234");
    expect(html).not.toContain("analytics-token");

    await unlocksToday(new Date("2026-12-16T23:59:59.999Z"));
    const [url, init] = sent.mock.calls[sent.mock.calls.length - 1];
    expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/account/analytics_engine/sql");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer analytics-token");
    expect(init?.body).toBe(
      "SELECT SUM(_sample_interval) AS unlocks FROM zippitry_events_local WHERE blob1 = 'unlock' AND timestamp >= toDateTime('2026-12-16 00:00:00')",
    );
    sent.mockImplementation(async () => Response.json({ data: [] }));
    expect(await unlocksToday()).toBe(0);
  });

  it("shows 'Not available' without its secrets, and asks nobody", async () => {
    const a = await admin();
    const sent = vi.spyOn(globalThis, "fetch");
    const html = await (await get("/admin", a.cookie)).text();
    expect(stat(html, "Unlocks today \\(UTC\\)")).toBe("Not available");
    expect(sent).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<Response>]>([
    ["is refused", async () => new Response("no", { status: 403 })],
    ["is not JSON", async () => new Response("<html>")],
    ["has another shape", async () => Response.json({ data: [{ unlocks: "many" }] })],
    ["fails", () => Promise.reject(new Error("network"))],
  ])("shows 'Not available' when the query %s", async (_, answer) => {
    configure();
    const a = await admin();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(answer);
    const res = await get("/admin", a.cookie);
    expect(res.status).toBe(200);
    expect(stat(await res.text(), "Unlocks today \\(UTC\\)")).toBe("Not available");
    expect(logged).toHaveBeenCalledOnce();
  });

  it("gives up on a slow answer", async () => {
    configure();
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Answers only by being aborted, as a fetch that hangs.
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const started = Date.now();
    expect(await unlocksToday()).toBeNull();
    expect(Date.now() - started).toBeLessThan(EVENTS_TIMEOUT_MS + 2_000);
  });
});

describe("events query values", () => {
  it("quotes ids and refuses anything that could leave the string", () => {
    const id = crypto.randomUUID();
    expect(sqlString(id)).toBe(`'${id}'`);
    for (const value of ["a'b", "a\\", 'a"', "a b", "a\n", "a;", "é", "x".repeat(201)]) {
      expect(() => sqlString(value)).toThrow(TypeError);
    }
    expect(sqlTime(new Date("2026-01-02T03:04:05.678Z"))).toBe("toDateTime('2026-01-02 03:04:05')");
  });

  it("sends no query for a refused value or dataset name", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const sent = vi.spyOn(globalThis, "fetch");
    const config = { ANALYTICS_ACCOUNT_ID: "a", ANALYTICS_API_TOKEN: "t" };
    const run = (dataset: string, value: string) =>
      queryEvents({ ...config, EVENTS_DATASET: dataset }, z.object({}), () => sqlString(value));
    expect(await run("events", "' OR 1=1 --")).toBeNull();
    expect(await run("events; DROP", "ok")).toBeNull();
    expect(sent).not.toHaveBeenCalled();
  });
});
