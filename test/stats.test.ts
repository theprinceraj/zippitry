import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { shareLinks } from "~/lib/share";
import { getDb } from "~/server/db/client";
import { leads, tenants, users } from "~/server/db/schema";
import { EVENTS_TIMEOUT_MS } from "~/server/events-query";
import { countLeads, saveLead } from "~/server/repo/leads";
import { addResourcePost, findPostUrls } from "~/server/repo/resource-posts";
import { createResource, deleteResource, setResourceStatus } from "~/server/repo/resources";
import { PLATFORM_SCOPE, tenantScope, type TenantScope } from "~/server/repo/scope";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";
import { readStats, tenantEvents } from "~/server/stats";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const NOW = "2026-12-16T15:30:00.000Z";

const analytics = env as { ANALYTICS_ACCOUNT_ID?: string; ANALYTICS_API_TOKEN?: string };
beforeEach(() => {
  analytics.ANALYTICS_ACCOUNT_ID = "account";
  analytics.ANALYTICS_API_TOKEN = "analytics-token";
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete analytics.ANALYTICS_ACCOUNT_ID;
  delete analytics.ANALYTICS_API_TOKEN;
});

async function workspace() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `s-${user.id.slice(-12)}`;
  const tenant = await createTenant(ctx, { ownerUserId: user.id, handle, displayName: "Name" });
  const cookie = (await startSession(db, user.id)).split(";")[0];
  return { scope: tenantScope(tenant.id), tenantId: tenant.id, handle, cookie };
}
type Workspace = Awaited<ReturnType<typeof workspace>>;

const addResource = async ({ scope }: Workspace, title: string) =>
  (await createResource(scope, db, { title })).id;

const get = (path: string, cookie = "", host = "app.localhost") =>
  exports.default.fetch(`http://${host}${path}`, {
    redirect: "manual",
    headers: { Cookie: cookie },
  });
const page = async (path: string, cookie: string) =>
  (await (await get(path, cookie)).text()).replaceAll("<!-- -->", "");
const stat = (html: string, label: string) =>
  new RegExp(`>${label}</dt><dd[^>]*>([^<]*)<`).exec(html)?.[1];
// The text of each cell in the row that contains `name`.
const row = (html: string, name: string) =>
  [...html.matchAll(/<tr>.*?<\/tr>/g)]
    .map(([tr]) => [...tr.matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/g)].map((m) => m[1]))
    .find(([first]) => first.includes(name))
    ?.slice(1);

// Which of the page's four queries a SQL text is.
const kindOf = (sql: string) => /GROUP BY (\w+)/.exec(sql)?.[1] ?? "totals";
type Rows = Record<string, Record<string, unknown>[]>;
// Stands in for the SQL API: 64-bit numbers are strings there.
function answer(rows: Rows, failing: string[] = []) {
  const queries: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const sql = z.string().parse(init?.body);
    queries.push(sql);
    const kind = kindOf(sql);
    return failing.includes(kind)
      ? new Response("no", { status: 422 })
      : Response.json({ data: rows[kind] ?? [] });
  });
  return queries;
}
const TOTALS = {
  profile_views: "50",
  resource_views: "1200",
  gate_clicks: "1500",
  unlocks: "300",
  downloads: "20",
  prompt_copies: "7",
};

describe("the events queries", () => {
  // The whole text, so any change to a query, its tenant filter or its weighting shows here.
  it("send exactly this SQL", async () => {
    const { scope, tenantId } = await workspace();
    const queries = answer({});
    await readStats(scope, new Date("2026-12-10T00:00:00.000Z"));
    const from = `FROM zippitry_events_local WHERE index1 = '${tenantId}' AND timestamp >= toDateTime('2026-12-10 00:00:00')`;
    expect(queries).toEqual([
      `SELECT SUM(if(blob1 = 'view' AND NOT (blob2 != ''), _sample_interval, 0)) AS profile_views, SUM(if(blob1 = 'view' AND blob2 != '', _sample_interval, 0)) AS resource_views, SUM(if(blob1 = 'gate_step_click', _sample_interval, 0)) AS gate_clicks, SUM(if(blob1 = 'unlock', _sample_interval, 0)) AS unlocks, SUM(if(blob1 = 'download', _sample_interval, 0)) AS downloads, SUM(if(blob1 = 'prompt_copy', _sample_interval, 0)) AS prompt_copies ${from}`,
      `SELECT blob2 AS resource_id, SUM(if(blob1 = 'view', _sample_interval, 0)) AS views, SUM(if(blob1 = 'unlock', _sample_interval, 0)) AS unlocks, SUM(if(blob1 = 'download', _sample_interval, 0)) AS downloads ${from} AND (blob2 != '' AND (blob1 = 'view' OR blob1 = 'unlock' OR blob1 = 'download')) GROUP BY resource_id ORDER BY unlocks DESC, views DESC LIMIT 10`,
      `SELECT blob4 AS platform, blob5 AS post_id, SUM(_sample_interval) AS unlocks ${from} AND (blob1 = 'unlock' AND blob5 != '') GROUP BY platform, post_id ORDER BY unlocks DESC LIMIT 10`,
      `SELECT blob3 AS source, SUM(if(blob1 = 'view' AND NOT (blob2 != ''), _sample_interval, 0)) AS profile_views, SUM(if(blob1 = 'view' AND blob2 != '', _sample_interval, 0)) AS resource_views, SUM(if(blob1 = 'unlock', _sample_interval, 0)) AS unlocks ${from} AND (blob1 = 'view' OR blob1 = 'unlock') GROUP BY source`,
    ]);
  });

  it("brackets the caller's condition, so an OR cannot leave the tenant", async () => {
    const { scope, tenantId } = await workspace();
    const queries = answer({});
    await tenantEvents(scope, new Date(0), z.object({}), { select: ["blob1"], where: "a OR b" });
    expect(queries).toEqual([
      `SELECT blob1 FROM zippitry_events_local WHERE index1 = '${tenantId}' AND timestamp >= toDateTime('1970-01-01 00:00:00') AND (a OR b)`,
    ]);
  });

  it("are not sent with SQL as a column name or limit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { scope } = await workspace();
    const queries = answer({});
    const anyRow = z.record(z.string(), z.unknown());
    const sql = "blob1 UNION ALL SELECT blob1 FROM zippitry_events_local";
    for (const bad of [{ groupBy: [sql] }, { orderBy: [sql] }, { limit: 1.5 }]) {
      expect(
        await tenantEvents(scope, new Date(0), anyRow, { select: ["blob1"], ...bad }),
      ).toBeNull();
    }
    expect(queries).toEqual([]);
  });

  it("are not sent without a real tenant scope", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { tenantId } = await workspace();
    const queries = answer({});
    const forged: unknown[] = [PLATFORM_SCOPE, { kind: "tenant", tenantId }];
    for (const scope of forged) {
      const query = { select: ["blob1"] };
      expect(
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what the types forbid
        await tenantEvents(scope as TenantScope, new Date(0), z.object({}), query),
      ).toBeNull();
    }
    expect(queries).toEqual([]);
  });
});

describe("/stats", () => {
  it("shows the funnel, top resources, top posts, sources and emails", async () => {
    const w = await workspace();
    const guide = await addResource(w, "Guide");
    const gone = await addResource(w, "Gone");
    await saveLead(w.scope, db, guide, "a@x.com");
    await saveLead(w.scope, db, gone, "b@x.com");
    await deleteResource(w.scope, db, gone);
    const postId = w.tenantId.replace(/\D/g, "").replace(/^0+/, "").slice(0, 15);
    const url = `https://x.com/me/status/${postId}`;
    await addResourcePost(w.scope, db, guide, { platform: "x", postId, url });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    answer({
      totals: [TOTALS],
      resource_id: [
        { resource_id: guide, views: "1000", unlocks: "290", downloads: "20" },
        { resource_id: gone, views: "200", unlocks: "10", downloads: "0" },
      ],
      platform: [
        { platform: "x", post_id: postId, unlocks: "40" },
        { platform: "instagram", post_id: "Cabc123", unlocks: "3" },
      ],
      source: [
        { source: "ig", profile_views: "30", resource_views: "900", unlocks: "250" },
        { source: "", profile_views: "20", resource_views: "300", unlocks: "50" },
      ],
    });

    const res = await get("/stats", w.cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const html = (await res.text()).replaceAll("<!-- -->", "");
    expect(stat(html, "Resource views")).toBe("1,200");
    expect(stat(html, "Follow and like clicks")).toBe("1,500");
    expect(stat(html, "Unlocks")).toBe("300");
    expect(stat(html, "Profile views")).toBe("50");
    expect(stat(html, "Downloads")).toBe("20");
    expect(stat(html, "Prompt copies")).toBe("7");
    expect(stat(html, "Emails collected")).toBe("2");
    expect(row(html, ">Guide</a>")).toEqual(["1,000", "290", "20"]);
    expect(row(html, "Deleted resource")).toEqual(["200", "10", "0"]);
    expect(row(html, `href="${url}"`)).toEqual(["40"]);
    expect(row(html, "post Cabc123 (not linked to a resource now)")).toEqual(["3"]);
    // Each dl holds only groups of one dt and one dd.
    const lists = [...html.matchAll(/<dl[^>]*>(.*?)<\/dl>/g)].map(([, inner]) => inner);
    expect(lists).toHaveLength(2);
    for (const inner of lists) {
      expect(inner).toMatch(
        /^(<div[^>]*><dt[^>]*>[^<]*<\/dt><dd[^>]*>[^<]*(<span[^>]*><\/span>)?<\/dd><\/div>)+$/,
      );
    }
    const sources = html.slice(html.indexOf("Where visitors came from"));
    expect(sources).toContain(
      "their visitors count under Other or unknown, so share links count best",
    );
    expect(row(sources, "Instagram")).toEqual(["30", "900", "250"]);
    expect(row(sources, "TikTok")).toEqual(["0", "0", "0"]);
    expect(row(sources, "Other or unknown")).toEqual(["20", "300", "50"]);
    expect(html).not.toContain("analytics-token");
    expect(logged).not.toHaveBeenCalled();
    // Long: the file's first request also loads the server build.
  }, 20_000);

  it.each([
    ["", "2026-11-17"],
    ["?days=7", "2026-12-10"],
    ["?days=30", "2026-11-17"],
    ["?days=90", "2026-09-18"],
    ["?days=3650", "2026-11-17"],
    ["?days=7'", "2026-11-17"],
  ])("%s starts at midnight UTC of %s, for events and emails", async (search, from) => {
    const w = await workspace();
    const resourceId = await addResource(w, "Guide");
    vi.useFakeTimers({ now: new Date(NOW), toFake: ["Date"] });
    const start = new Date(`${from}T00:00:00.000Z`).getTime();
    await db.insert(leads).values([
      { tenantId: w.tenantId, resourceId, email: "in@x.com", createdAt: new Date(start) },
      { tenantId: w.tenantId, resourceId, email: "out@x.com", createdAt: new Date(start - 1) },
    ]);
    const queries = answer({ totals: [TOTALS] });
    const html = await page(`/stats${search}`, w.cookie);
    expect(html).toContain(`${from} to 2026-12-16, in UTC`);
    expect(stat(html, "Emails collected")).toBe("1");
    expect(queries).toHaveLength(4);
    for (const sql of queries) expect(sql).toContain(`toDateTime('${from} 00:00:00')`);
  });

  it("shows zeros when nothing happened", async () => {
    const { cookie } = await workspace();
    answer({});
    const html = await page("/stats", cookie);
    expect(stat(html, "Unlocks")).toBe("0");
    expect(html).toContain("Nothing in these days yet.");
    expect(html).toContain("No unlocks from a pasted post link in these days.");
    expect(html.toLowerCase()).not.toContain("not available");
  });

  it("keeps the rest when one query fails", async () => {
    const w = await workspace();
    const guide = await addResource(w, "Guide");
    const rows = {
      totals: [TOTALS],
      resource_id: [{ resource_id: guide, views: 5, unlocks: 4, downloads: 3 }],
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    answer(rows, ["platform"]);
    let html = await page("/stats", w.cookie);
    expect(stat(html, "Unlocks")).toBe("300");
    expect(row(html, ">Guide</a>")).toEqual(["5", "4", "3"]);
    expect(html.match(/Not available right now/g)).toHaveLength(1);
    expect(logged).toHaveBeenCalledOnce();

    answer(rows, ["totals"]);
    html = await page("/stats", w.cookie);
    expect(stat(html, "Profile views")).toBe("Not available");
    expect(stat(html, "Emails collected")).toBe("0");
    expect(row(html, ">Guide</a>")).toEqual(["5", "4", "3"]);
  });

  it("still shows emails and share links without the token, and asks nobody", async () => {
    const w = await workspace();
    await saveLead(w.scope, db, await addResource(w, "Guide"), "a@x.com");
    delete analytics.ANALYTICS_API_TOKEN;
    const queries = answer({});
    const html = await page("/stats", w.cookie);
    expect(html).toContain("Stats are not available right now.");
    expect(stat(html, "Emails collected")).toBe("1");
    expect(html).toContain(`http://${w.handle}.localhost/?s=ig`);
    expect(queries).toEqual([]);
  });

  it("waits for all slow queries together, not one after another", async () => {
    const { scope } = await workspace();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const started = Date.now();
    expect(await readStats(scope, new Date())).toEqual({
      totals: null,
      resources: null,
      posts: null,
      sources: null,
    });
    expect(Date.now() - started).toBeLessThan(EVENTS_TIMEOUT_MS * 2);
  });

  it("needs a session and the app host", async () => {
    const w = await workspace();
    const queries = answer({});
    const signedOut = await get("/stats?days=7");
    expect(signedOut.status).toBe(302);
    expect(signedOut.headers.get("Location")).toBe("/login?redirectTo=%2Fstats%3Fdays%3D7");
    expect((await get("/stats", w.cookie, `${w.handle}.localhost`)).status).toBe(404);
    expect((await get("/stats", w.cookie, "localhost")).status).toBe(404);
    expect(queries).toEqual([]);
  });

  it("stays readable while suspended, without share links", async () => {
    const w = await workspace();
    const id = await addResource(w, "Guide");
    await setResourceStatus(w.scope, db, id, "published");
    await db.update(tenants).set({ status: "suspended" }).where(eq(tenants.id, w.tenantId));
    answer({ totals: [TOTALS] });
    const html = await page("/stats", w.cookie);
    expect(stat(html, "Unlocks")).toBe("300");
    expect(html).not.toContain("?s=");
    expect(await page(`/resources/${id}`, w.cookie)).not.toContain("?s=");
  });

  it("is linked from the dashboard", async () => {
    const { cookie } = await workspace();
    expect(await page("/", cookie)).toContain('href="/stats"');
  });
});

describe("the stats' D1 reads", () => {
  it("count and find only the scope's rows", async () => {
    const mine = await workspace();
    const other = await workspace();
    const theirs = await addResource(other, "Theirs");
    await saveLead(other.scope, db, theirs, "them@x.com");
    const post = { platform: "instagram", postId: "Cabc123" } as const;
    const url = "https://www.instagram.com/p/Cabc123/";
    await addResourcePost(other.scope, db, theirs, { ...post, url });

    expect(await countLeads(mine.scope, db, new Date(0))).toBe(0);
    expect(await countLeads(other.scope, db, new Date(0))).toBe(1);
    expect(await findPostUrls(mine.scope, db, [post])).toEqual([]);
    expect(await findPostUrls(other.scope, db, [post])).toEqual([{ ...post, url }]);
    // The id on another platform is another post, and asking for none gives none.
    expect(await findPostUrls(other.scope, db, [{ ...post, platform: "x" }])).toEqual([]);
    expect(await findPostUrls(other.scope, db, [])).toEqual([]);
  });

  it("never name another workspace's resource or post", async () => {
    const mine = await workspace();
    const other = await workspace();
    const theirs = await addResource(other, "Theirs");
    const url = "https://www.instagram.com/p/Cabc123/";
    await addResourcePost(other.scope, db, theirs, {
      platform: "instagram",
      postId: "Cabc123",
      url,
    });
    answer({
      resource_id: [{ resource_id: theirs, views: 1, unlocks: 1, downloads: 1 }],
      platform: [{ platform: "instagram", post_id: "Cabc123", unlocks: 1 }],
    });
    const html = await page("/stats", mine.cookie);
    expect(html).toContain("Deleted resource");
    expect(html).not.toContain("Theirs");
    expect(html).not.toContain(url);
  });
});

describe("share links", () => {
  it("are the page's address with each source, on the port of local dev", () => {
    expect(shareLinks("http://me.localhost:5173/r/guide").map(({ url }) => url)).toEqual([
      "http://me.localhost:5173/r/guide?s=x",
      "http://me.localhost:5173/r/guide?s=ig",
      "http://me.localhost:5173/r/guide?s=tt",
      "http://me.localhost:5173/r/guide?s=yt",
    ]);
  });

  it("are on a published resource's page only", async () => {
    const w = await workspace();
    const id = await addResource(w, "Guide");
    expect(await page(`/resources/${id}`, w.cookie)).not.toContain("?s=");
    await setResourceStatus(w.scope, db, id, "published");
    const html = await page(`/resources/${id}`, w.cookie);
    for (const source of ["x", "ig", "tt", "yt"]) {
      expect(html).toContain(`http://${w.handle}.localhost/r/guide?s=${source}<`);
    }
    expect(html).toContain('Copy<span class="sr-only"> Instagram link</span></button>');
  });

  it("name sources that a visit is counted under", async () => {
    const w = await workspace();
    const id = await addResource(w, "Guide");
    await setResourceStatus(w.scope, db, id, "published");
    const write = vi.spyOn(env.EVENTS, "writeDataPoint").mockImplementation(() => {});
    for (const { source, url } of shareLinks(`http://${w.handle}.localhost/r/guide`)) {
      write.mockClear();
      expect((await exports.default.fetch(url)).status).toBe(200);
      expect(write.mock.calls[0][0]?.blobs?.slice(0, 3)).toEqual(["view", id, source]);
    }
  });
});
