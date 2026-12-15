import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { csvRow } from "~/lib/csv";
import { getDb } from "~/server/db/client";
import { leads, tenants, users } from "~/server/db/schema";
import { DELETED_RESOURCES, listLeads, saveLead } from "~/server/repo/leads";
import { createResource, deleteResource, updateResource } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };

afterEach(() => {
  vi.restoreAllMocks();
});

async function workspace() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `l-${user.id.slice(-12)}`;
  const tenant = await createTenant(ctx, { ownerUserId: user.id, handle, displayName: "Name" });
  const cookie = (await startSession(db, user.id)).split(";")[0];
  return { scope: tenantScope(tenant.id), tenantId: tenant.id, handle, cookie };
}
type Workspace = Awaited<ReturnType<typeof workspace>>;

const addResource = async ({ scope }: Workspace, title: string) =>
  (await createResource(scope, db, { title })).id;

// `count` leads, oldest first: p0000@x.com, p0001@x.com, ... with ids in that order.
async function addMany({ tenantId }: Workspace, resourceId: string, count: number) {
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `00000000-0000-7000-8000-${tenantId.slice(-6)}${String(i).padStart(6, "0")}`,
    tenantId,
    resourceId,
    email: `p${String(i).padStart(4, "0")}@x.com`,
  }));
  // D1 takes 100 bound parameters per query.
  for (let i = 0; i < rows.length; i += 20) await db.insert(leads).values(rows.slice(i, i + 20));
}

const get = (path: string, cookie = "", host = "app.localhost") =>
  exports.default.fetch(`http://${host}${path}`, {
    redirect: "manual",
    headers: { Cookie: cookie },
  });
const emailsIn = (html: string) => [...html.matchAll(/>([^<>\s]+@x\.com)</g)].map((m) => m[1]);
const olderLink = (html: string) =>
  /href="([^"]*before=[^"]*)"[^>]*>Older</.exec(html)?.[1].replaceAll("&amp;", "&");

describe("listLeads", () => {
  it("returns only the scope's leads, also for another workspace's resource id", async () => {
    const mine = await workspace();
    const other = await workspace();
    const myResource = await addResource(mine, "Mine");
    const otherResource = await addResource(other, "Theirs");
    await saveLead(mine.scope, db, myResource, "me@x.com");
    await saveLead(other.scope, db, otherResource, "them@x.com");

    const all = await listLeads(mine.scope, db, { limit: 10 });
    expect(all.map((l) => [l.email, l.title])).toEqual([["me@x.com", "Mine"]]);
    expect(await listLeads(mine.scope, db, { resource: otherResource, limit: 10 })).toEqual([]);
  });

  it("shows a resource's current title, and the saved one after a delete", async () => {
    const w = await workspace();
    const kept = await addResource(w, "Old name");
    const gone = await addResource(w, "Gone");
    await saveLead(w.scope, db, kept, "a@x.com");
    await saveLead(w.scope, db, gone, "b@x.com");
    await updateResource(w.scope, db, kept, { title: "New name" });
    await deleteResource(w.scope, db, gone);

    const titles = async (resource?: string) =>
      new Set((await listLeads(w.scope, db, { resource, limit: 10 })).map((l) => l.title));
    expect(await titles()).toEqual(new Set(["Gone", "New name"]));
    expect(await titles(kept)).toEqual(new Set(["New name"]));
    expect(await titles(DELETED_RESOURCES)).toEqual(new Set(["Gone"]));
  });
});

describe("/leads", () => {
  it("pages through every lead once, newest first, keeping the filter", async () => {
    const w = await workspace();
    const big = await addResource(w, "Big");
    const small = await addResource(w, "Small");
    await addMany(w, big, 120);
    await saveLead(w.scope, db, small, "small@x.com");

    const seen: string[] = [];
    const sizes: number[] = [];
    let path: string | undefined = `/leads?resource=${big}`;
    while (path) {
      const res = await get(path, w.cookie);
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      const html = await res.text();
      const emails = emailsIn(html);
      sizes.push(emails.length);
      seen.push(...emails);
      path = olderLink(html);
    }
    expect(sizes).toEqual([50, 50, 20]);
    expect(seen).toEqual(
      Array.from({ length: 120 }, (_, i) => `p${String(119 - i).padStart(4, "0")}@x.com`),
    );
    expect(seen).not.toContain("small@x.com");
    expect(emailsIn(await (await get("/leads", w.cookie)).text())).toContain("small@x.com");
  });

  it("shows nothing for another workspace's resource, as an unknown one", async () => {
    const w = await workspace();
    const other = await workspace();
    const theirs = await addResource(other, "Theirs");
    await saveLead(other.scope, db, theirs, "them@x.com");
    const html = await (await get(`/leads?resource=${theirs}`, w.cookie)).text();
    expect(html).toContain("No leads here.");
    expect(html).toMatch(/<option[^>]*selected=""[^>]*>Unknown resource</);
    expect(html).not.toContain("them@x.com");
    expect(html).not.toContain("Theirs");
  });

  it("marks leads of deleted resources and filters to them", async () => {
    const w = await workspace();
    const gone = await addResource(w, "Gone");
    const kept = await addResource(w, "Kept");
    await saveLead(w.scope, db, gone, "gone@x.com");
    await saveLead(w.scope, db, kept, "kept@x.com");
    await deleteResource(w.scope, db, gone);
    const html = await (await get("/leads?resource=deleted", w.cookie)).text();
    expect(emailsIn(html)).toEqual(["gone@x.com"]);
    expect(html).toContain("(deleted)");
  });

  it.each(["/leads", "/leads/export"])("%s needs a session and the app host", async (path) => {
    const w = await workspace();
    const signedOut = await get(path);
    expect(signedOut.status).toBe(302);
    expect(signedOut.headers.get("Location")).toContain("/login");
    expect((await get(path, w.cookie, `${w.handle}.localhost`)).status).toBe(404);
  });

  it.each(["/leads", "/leads/export"])("%s stays readable while suspended", async (path) => {
    const w = await workspace();
    await saveLead(w.scope, db, await addResource(w, "Guide"), "a@x.com");
    await db.update(tenants).set({ status: "suspended" }).where(eq(tenants.id, w.tenantId));
    const res = await get(path, w.cookie);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("a@x.com");
  });
});

describe("/leads/export", () => {
  it("streams all of the workspace's leads, across batches, and no one else's", async () => {
    const w = await workspace();
    const other = await workspace();
    await saveLead(other.scope, db, await addResource(other, "Theirs"), "them@x.com");
    const gone = await addResource(w, '=HYPERLINK("http://evil")');
    await saveLead(w.scope, db, gone, "+1+1@x.com");
    await deleteResource(w.scope, db, gone);
    await addMany(w, await addResource(w, 'Said "hi", twice'), 1001);

    const res = await get("/leads/export?resource=ignored", w.cookie);
    expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toMatch(
      /^attachment; filename="leads-\d{4}-\d\d-\d\d\.csv"$/,
    );
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(bytes.slice(0, 3)).toEqual(new Uint8Array([0xef, 0xbb, 0xbf]));
    const lines = new TextDecoder().decode(bytes).split("\r\n");
    expect(lines[0]).toBe('"Email","Resource","Collected at (UTC)"');
    expect(lines.pop()).toBe("");
    expect(lines).toHaveLength(1 + 1002);
    expect(new Set(lines).size).toBe(lines.length);
    expect(lines[1]).toMatch(/^"'\+1\+1@x\.com","'=HYPERLINK\(""http:\/\/evil""\)","\d{4}-.*Z"$/);
    expect(lines[2]).toMatch(/^"p1000@x\.com","Said ""hi"", twice",/);
    expect(lines.join()).not.toContain("them@x.com");
  });

  it("breaks off, and logs it, when a later read fails", async () => {
    const w = await workspace();
    await addMany(w, await addResource(w, "Guide"), 1001);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const prepare = env.DB.prepare.bind(env.DB);
    let reads = 0;
    vi.spyOn(env.DB, "prepare").mockImplementation((query) => {
      if (query.includes('from "leads"') && ++reads === 2) throw new Error("D1 is down");
      return prepare(query);
    });
    const res = await get("/leads/export", w.cookie);
    await expect(res.text()).rejects.toThrow("leads export broke off");
    expect(reads).toBe(2);
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "leads export broke off",
        requestId: res.headers.get("x-request-id"),
      }),
    );
    expect(JSON.stringify(logged.mock.calls)).not.toContain("@x.com");
  });

  it("ends cleanly when the leads fill the last batch exactly", async () => {
    const w = await workspace();
    await addMany(w, await addResource(w, "Guide"), 1000);
    const lines = (await (await get("/leads/export", w.cookie)).text()).split("\r\n");
    expect(lines).toHaveLength(1 + 1000 + 1);
  });

  it("is only the header for a workspace without leads", async () => {
    const { cookie } = await workspace();
    expect(await (await get("/leads/export", cookie)).text()).toBe(
      '"Email","Resource","Collected at (UTC)"\r\n',
    );
  });
});

describe("csvRow", () => {
  it.each(["=1", "+1", "-1", "@a", "\t=1", "\r=1", "\n=1", "＝1"])("neutralises %j", (cell) => {
    expect(csvRow([cell])).toBe(`"'${cell}"\r\n`);
  });
  it("quotes every cell and leaves ordinary text alone", () => {
    expect(csvRow(["a@x.com", 'a"b', "c,d", ""])).toBe('"a@x.com","a""b","c,d",""\r\n');
  });
});
