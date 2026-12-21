// The nightly rollup into stats_daily (SPEC §8a), and /stats reading days older than Analytics
// Engine keeps from it.
import { createScheduledController } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import worker from "../workers/app";

import { getDb } from "~/server/db/client";
import { statsDaily, users } from "~/server/db/schema";
import { createResource } from "~/server/repo/resources";
import { PLATFORM_SCOPE, tenantScope } from "~/server/repo/scope";
import { replaceStatsDays, sumStatsDays, type StatsDayRow } from "~/server/repo/stats-daily";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";
import { ROLLUP_ROWS } from "~/server/stats";
import { CRON_ROLLUP_HOUR, rollUpStats } from "~/server/stats-rollup";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const AT = Date.parse("2026-12-16T01:00:00.000Z");

const analytics = env as { ANALYTICS_ACCOUNT_ID?: string; ANALYTICS_API_TOKEN?: string };
beforeEach(async () => {
  analytics.ANALYTICS_ACCOUNT_ID = "account";
  analytics.ANALYTICS_API_TOKEN = "analytics-token";
  // Days of other tests' workspaces would show in the rollup's rows.
  await db.delete(statsDaily);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete analytics.ANALYTICS_ACCOUNT_ID;
  delete analytics.ANALYTICS_API_TOKEN;
});

async function workspace() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `r-${user.id.slice(-12)}`;
  const tenant = await createTenant(ctx, { ownerUserId: user.id, handle, displayName: "Name" });
  const cookie = (await startSession(db, user.id)).split(";")[0];
  return { scope: tenantScope(tenant.id), tenantId: tenant.id, cookie };
}

const counts = { views: 0, gateClicks: 0, unlocks: 0, downloads: 0, promptCopies: 0, emails: 0 };
const dayRow = (tenantId: string, over: Partial<StatsDayRow> = {}): StatsDayRow => ({
  tenantId,
  resourceId: "",
  source: "",
  ...counts,
  ...over,
});

// Stands in for the SQL API: answers each day's query (by its start) with `rows`, or fails.
function answer(byDay: Record<string, Record<string, unknown>[] | "fail">) {
  const queries: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const sql = z.string().parse(init?.body);
    queries.push(sql);
    const day = /timestamp >= toDateTime\('(\d{4}-\d\d-\d\d)/.exec(sql)?.[1] ?? "";
    const rows = byDay[day] ?? [];
    return rows === "fail" ? new Response("no", { status: 422 }) : Response.json({ data: rows });
  });
  return queries;
}
const aeRow = (tenantId: string, over: Record<string, unknown> = {}) => ({
  tenant_id: tenantId,
  resource_id: "",
  source: "",
  views: "0",
  gate_clicks: "0",
  unlocks: "0",
  downloads: "0",
  prompt_copies: "0",
  emails: "0",
  ...over,
});
const rowsOf = (tenantId: string) =>
  db
    .select()
    .from(statsDaily)
    .where(eq(statsDaily.tenantId, tenantId))
    .orderBy(statsDaily.day, statsDaily.resourceId, statsDaily.source);

const countOf = (event: string) => `SUM(if(blob1 = '${event}', _sample_interval, 0))`;

// A cron run at hour UTC on AT's day.
const runCron = (hour: number, cron = "0 * * * *") => {
  const at = new Date(AT);
  at.setUTCHours(hour, cron === "30 3 * * *" ? 30 : 0);
  return worker.scheduled(createScheduledController({ scheduledTime: at.getTime(), cron }), env);
};

describe("the nightly rollup", () => {
  it("reads yesterday and the day before, of every workspace, with exactly this SQL", async () => {
    const queries = answer({});
    await rollUpStats(db, AT);
    const select = `SELECT index1 AS tenant_id, blob2 AS resource_id, blob3 AS source, ${countOf("view")} AS views, ${countOf("gate_step_click")} AS gate_clicks, ${countOf("unlock")} AS unlocks, ${countOf("download")} AS downloads, ${countOf("prompt_copy")} AS prompt_copies, ${countOf("email_captured")} AS emails FROM zippitry_events_local`;
    const group = "GROUP BY tenant_id, resource_id, source LIMIT 10000";
    expect(queries).toEqual([
      `${select} WHERE timestamp >= toDateTime('2026-12-15 00:00:00') AND timestamp < toDateTime('2026-12-16 00:00:00') ${group}`,
      `${select} WHERE timestamp >= toDateTime('2026-12-14 00:00:00') AND timestamp < toDateTime('2026-12-15 00:00:00') ${group}`,
    ]);
  });

  it("saves each day per resource and source, and running again changes nothing", async () => {
    const w = await workspace();
    const other = await workspace();
    const guide = (await createResource(w.scope, db, { title: "Guide" })).id;
    answer({
      "2026-12-15": [
        aeRow(w.tenantId, { source: "ig", views: "30" }),
        aeRow(w.tenantId, {
          resource_id: guide,
          source: "ig",
          views: "900",
          gate_clicks: "700",
          unlocks: "250",
          downloads: "12",
          prompt_copies: "3",
          emails: "5",
        }),
        aeRow(other.tenantId, { views: "1" }),
      ],
      "2026-12-14": [aeRow(w.tenantId, { resource_id: guide, unlocks: "2" })],
    });
    await rollUpStats(db, AT);
    const saved = await rowsOf(w.tenantId);
    expect(saved).toEqual([
      { ...dayRow(w.tenantId, { resourceId: guide, unlocks: 2 }), day: "2026-12-14" },
      { ...dayRow(w.tenantId, { source: "ig", views: 30 }), day: "2026-12-15" },
      {
        ...dayRow(w.tenantId, {
          resourceId: guide,
          source: "ig",
          views: 900,
          gateClicks: 700,
          unlocks: 250,
          downloads: 12,
          promptCopies: 3,
          emails: 5,
        }),
        day: "2026-12-15",
      },
    ]);
    expect(await rowsOf(other.tenantId)).toEqual([
      { ...dayRow(other.tenantId, { views: 1 }), day: "2026-12-15" },
    ]);

    await rollUpStats(db, AT);
    expect(await rowsOf(w.tenantId)).toEqual(saved);
  });

  it("replaces a day whole, and leaves the other days alone", async () => {
    const w = await workspace();
    await replaceStatsDays(PLATFORM_SCOPE, db, [
      { day: "2026-12-01", rows: [dayRow(w.tenantId, { views: 7 })] },
      { day: "2026-12-15", rows: [dayRow(w.tenantId, { source: "x", views: 99 })] },
    ]);
    answer({ "2026-12-15": [aeRow(w.tenantId, { views: "4" })] });
    await rollUpStats(db, AT);
    expect(await rowsOf(w.tenantId)).toEqual([
      { ...dayRow(w.tenantId, { views: 7 }), day: "2026-12-01" },
      { ...dayRow(w.tenantId, { views: 4 }), day: "2026-12-15" },
    ]);
  });

  it("keeps a day it cannot read as it was, saves the other, and fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const w = await workspace();
    await replaceStatsDays(PLATFORM_SCOPE, db, [
      { day: "2026-12-14", rows: [dayRow(w.tenantId, { views: 3 })] },
    ]);
    answer({ "2026-12-15": [aeRow(w.tenantId, { views: "4" })], "2026-12-14": "fail" });
    await expect(rollUpStats(db, AT)).rejects.toThrow("stats rollup could not read every day");
    expect(await rowsOf(w.tenantId)).toEqual([
      { ...dayRow(w.tenantId, { views: 3 }), day: "2026-12-14" },
      { ...dayRow(w.tenantId, { views: 4 }), day: "2026-12-15" },
    ]);
  });

  it("keeps a day whose answer reached the row limit as it was", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const w = await workspace();
    await replaceStatsDays(PLATFORM_SCOPE, db, [
      { day: "2026-12-15", rows: [dayRow(w.tenantId, { views: 3 })] },
    ]);
    const full = Array.from({ length: ROLLUP_ROWS }, (_, i) =>
      aeRow(w.tenantId, { resource_id: `r${i}`, views: "1" }),
    );
    answer({ "2026-12-15": full });
    await expect(rollUpStats(db, AT)).rejects.toThrow("stats rollup could not read every day");
    expect(await rowsOf(w.tenantId)).toEqual([
      { ...dayRow(w.tenantId, { views: 3 }), day: "2026-12-15" },
    ]);
  });
  it("skips rows that are not ours or count nothing here", async () => {
    const w = await workspace();
    answer({
      "2026-12-15": [
        aeRow(w.tenantId, { source: "zz", views: "1" }),
        aeRow("", { views: "1" }),
        // Only match_fail events.
        aeRow(w.tenantId, { source: "x" }),
        aeRow(w.tenantId, { views: "1.4" }),
      ],
    });
    await rollUpStats(db, AT);
    expect(await rowsOf(w.tenantId)).toEqual([
      { ...dayRow(w.tenantId, { views: 1 }), day: "2026-12-15" },
    ]);
  });

  it("writes only with PLATFORM_SCOPE", async () => {
    const w = await workspace();
    await expect(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what the types forbid
      replaceStatsDays(w.scope as unknown as typeof PLATFORM_SCOPE, db, []),
    ).rejects.toThrow("replaceStatsDays needs PLATFORM_SCOPE");
  });

  it("runs in the hourly cron at its hour only", async () => {
    const queries = answer({});
    for (const hour of [0, CRON_ROLLUP_HOUR + 1, 23]) await runCron(hour).catch(() => {});
    await runCron(3, "30 3 * * *").catch(() => {});
    expect(queries.filter((sql) => sql.includes("index1 AS tenant_id"))).toEqual([]);
    await runCron(CRON_ROLLUP_HOUR).catch(() => {});
    expect(queries.filter((sql) => sql.includes("index1 AS tenant_id"))).toHaveLength(2);
  });
});

describe("stats_daily on /stats", () => {
  const NOW = "2026-12-16T15:30:00.000Z";
  // Analytics Engine's 90 days start here.
  const EVENTS_FROM = "2026-09-18";

  it("only sums the workspace's days in the range", async () => {
    const w = await workspace();
    const other = await workspace();
    await replaceStatsDays(PLATFORM_SCOPE, db, [
      { day: "2026-01-01", rows: [dayRow(w.tenantId, { views: 1 })] },
      {
        day: "2026-05-01",
        rows: [
          dayRow(w.tenantId, { views: 10, gateClicks: 4, promptCopies: 2 }),
          dayRow(w.tenantId, { resourceId: "r1", source: "x", views: 5, unlocks: 3 }),
          // Counts nothing the lists show: left out of them, not of the totals.
          dayRow(w.tenantId, { resourceId: "r2", source: "tt", gateClicks: 9 }),
          dayRow(other.tenantId, { views: 100 }),
        ],
      },
      { day: "2026-06-01", rows: [dayRow(w.tenantId, { views: 1000 })] },
    ]);
    expect(await sumStatsDays(w.scope, db, "2026-02-01", "2026-06-01")).toEqual({
      totals: {
        profile_views: 10,
        resource_views: 5,
        gate_clicks: 13,
        unlocks: 3,
        downloads: 0,
        prompt_copies: 2,
      },
      resources: [{ resource_id: "r1", views: 5, unlocks: 3, downloads: 0 }],
      sources: [
        { source: "", profile_views: 10, resource_views: 0, unlocks: 0 },
        { source: "x", profile_views: 0, resource_views: 5, unlocks: 3 },
      ],
    });
  });

  it("adds the older days to the events of the last 90 for the last 365 days", async () => {
    const w = await workspace();
    const guide = (await createResource(w.scope, db, { title: "Guide" })).id;
    const old = (await createResource(w.scope, db, { title: "Old" })).id;
    await replaceStatsDays(PLATFORM_SCOPE, db, [
      // Before the range: left out.
      { day: "2025-12-16", rows: [dayRow(w.tenantId, { views: 1000 })] },
      {
        day: "2026-03-01",
        rows: [
          dayRow(w.tenantId, { views: 5, gateClicks: 2 }),
          dayRow(w.tenantId, { resourceId: guide, source: "ig", views: 50, unlocks: 20 }),
          dayRow(w.tenantId, { resourceId: old, source: "x", views: 40, unlocks: 30 }),
        ],
      },
      // Analytics Engine still has it: counted from there only.
      { day: EVENTS_FROM, rows: [dayRow(w.tenantId, { views: 1000 })] },
    ]);
    vi.useFakeTimers({ now: new Date(NOW), toFake: ["Date"] });
    const queries: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const sql = z.string().parse(init?.body);
      queries.push(sql);
      const kind = /GROUP BY (\w+)/.exec(sql)?.[1] ?? "totals";
      const data: Record<string, unknown[]> = {
        totals: [
          {
            profile_views: "1",
            resource_views: "100",
            gate_clicks: "8",
            unlocks: "15",
            downloads: "4",
            prompt_copies: "1",
          },
        ],
        resource_id: [{ resource_id: guide, views: "100", unlocks: "15", downloads: "4" }],
        platform: [{ platform: "instagram", post_id: "Cabc123", unlocks: "6" }],
        source: [{ source: "ig", profile_views: "1", resource_views: "100", unlocks: "15" }],
      };
      return Response.json({ data: data[kind] ?? [] });
    });
    const res = await exports.default.fetch("http://app.localhost/stats?days=365", {
      headers: { Cookie: w.cookie },
    });
    const html = (await res.text()).replaceAll("<!-- -->", "");
    const stat = (label: string) => new RegExp(`>${label}</dt><dd[^>]*>([^<]*)<`).exec(html)?.[1];
    const row = (name: string, within = html) =>
      [...within.matchAll(/<tr>.*?<\/tr>/g)]
        .map(([tr]) => [...tr.matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/g)].map((m) => m[1]))
        .find(([first]) => first.includes(name))
        ?.slice(1);

    expect(html).toContain("2025-12-17 to 2026-12-16, in UTC");
    expect(html).toContain("Days more than 90 days ago come from totals saved each night");
    expect(html).toContain("in the last 90 days: older days are kept without posts");
    // The events are read from the start of their 90 days, every resource of them.
    expect(queries).toHaveLength(4);
    for (const sql of queries) expect(sql).toContain(`toDateTime('${EVENTS_FROM} 00:00:00')`);
    expect(queries.find((sql) => sql.includes("GROUP BY resource_id"))).not.toContain("LIMIT");
    expect(stat("Profile views")).toBe("6");
    expect(stat("Resource views")).toBe("190");
    expect(stat("Follow and like clicks")).toBe("10");
    expect(stat("Unlocks")).toBe("65");
    expect(stat("Downloads")).toBe("4");
    expect(row(">Guide</a>")).toEqual(["150", "35", "4"]);
    expect(row(">Old</a>")).toEqual(["40", "30", "0"]);
    expect(html.indexOf(">Guide</a>")).toBeLessThan(html.indexOf(">Old</a>"));
    const sources = html.slice(html.indexOf("Where visitors came from"));
    expect(row("Instagram", sources)).toEqual(["1", "150", "35"]);
    expect(row("X", sources)).toEqual(["0", "40", "30"]);
    expect(row("Other or unknown", sources)).toEqual(["5", "0", "0"]);
  });
});
