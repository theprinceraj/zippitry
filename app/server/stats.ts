// The numbers of /stats (SPEC §8a): one workspace's events since a moment, read from Analytics
// Engine. Each part is null when it is not available, whatever happened to the others.
import { env } from "cloudflare:workers";
import { z } from "zod";

import { SOCIAL_PLATFORMS } from "./db/schema";
import type { TrackedEvent } from "./events";
import { queryEvents, sqlString, sqlTime } from "./events-query";
import type { Db } from "./db/client";
import { logError } from "./log";
import { type PlatformScope, type Scope, scopeTenantId, type TenantScope } from "./repo/scope";
import { sumStatsDays } from "./repo/stats-daily";

const TOP_ROWS = 10;

const count = z.coerce.number();
const is = (event: TrackedEvent["event"]) => `blob1 = ${sqlString(event)}`;
const ON_RESOURCE = `blob2 != ${sqlString("")}`;
// Rows are sampled, so each one counts for `_sample_interval` events.
const countOf = (condition: string) => `SUM(if(${condition}, _sample_interval, 0))`;

// `select` and `where` are SQL; the rest are names of selected columns and a number, never SQL.
type Query<Column extends string> = {
  select: string[];
  // Events before this moment only; every one since `since` when absent.
  until?: Date;
  where?: string;
  groupBy?: Column[];
  // Highest first.
  orderBy?: Column[];
  limit?: number;
};

function columns(names: string[]) {
  if (!names.every((name) => /^\w+$/.test(name))) throw new TypeError("Not a column name");
  return names.join(", ");
}

// The only ways this module reads events: a tenant scope adds the tenant filter, so no query goes
// without it, and PLATFORM_SCOPE (the nightly rollup) reads every workspace. `where` is bracketed,
// as an OR in it would otherwise get around that filter.
function scopedEvents<T>(
  scope: Scope,
  since: Date,
  row: z.ZodType<T>,
  { select, until, where, groupBy, orderBy, limit }: Query<keyof NoInfer<T> & string>,
  { tenantOnly = false, timeoutMs }: { tenantOnly?: boolean; timeoutMs?: number } = {},
) {
  return queryEvents(
    env,
    row,
    (dataset) => {
      const tenantId = scopeTenantId(scope);
      if (tenantOnly && tenantId === null) throw new TypeError("tenantEvents needs a tenant scope");
      if (limit !== undefined && !Number.isInteger(limit)) throw new TypeError("Not a limit");
      return [
        `SELECT ${select.join(", ")} FROM ${dataset}`,
        `WHERE ${tenantId === null ? "" : `index1 = ${sqlString(tenantId)} AND `}timestamp >= ${sqlTime(since)}`,
        until && `AND timestamp < ${sqlTime(until)}`,
        where && `AND (${where})`,
        groupBy && `GROUP BY ${columns(groupBy)}`,
        orderBy && `ORDER BY ${orderBy.map((name) => `${columns([name])} DESC`).join(", ")}`,
        limit !== undefined && `LIMIT ${limit}`,
      ]
        .filter(Boolean)
        .join(" ");
    },
    timeoutMs,
  );
}

export function tenantEvents<T>(
  scope: TenantScope,
  since: Date,
  row: z.ZodType<T>,
  query: Query<keyof NoInfer<T> & string>,
) {
  return scopedEvents(scope, since, row, query, { tenantOnly: true });
}

const totalsRow = z.object({
  profile_views: count,
  resource_views: count,
  gate_clicks: count,
  unlocks: count,
  downloads: count,
  prompt_copies: count,
});
const NO_EVENTS: Totals = {
  profile_views: 0,
  resource_views: 0,
  gate_clicks: 0,
  unlocks: 0,
  downloads: 0,
  prompt_copies: 0,
};
const resourceRow = z.object({
  resource_id: z.string(),
  views: count,
  unlocks: count,
  downloads: count,
});
const postRow = z.object({
  platform: z.enum(SOCIAL_PLATFORMS),
  post_id: z.string(),
  unlocks: count,
});
const sourceRow = z.object({
  source: z.string(),
  profile_views: count,
  resource_views: count,
  unlocks: count,
});

const profileViews = `${countOf(`${is("view")} AND NOT (${ON_RESOURCE})`)} AS profile_views`;
const resourceViews = `${countOf(`${is("view")} AND ${ON_RESOURCE}`)} AS resource_views`;
const unlocks = `${countOf(is("unlock"))} AS unlocks`;
const downloads = `${countOf(is("download"))} AS downloads`;

// `resourceLimit` undefined: every resource, so the rows can be added to older days'.
async function readEvents(scope: TenantScope, since: Date, resourceLimit: number | undefined) {
  const [totals, resources, posts, sources] = await Promise.all([
    tenantEvents(scope, since, totalsRow, {
      select: [
        profileViews,
        resourceViews,
        `${countOf(is("gate_step_click"))} AS gate_clicks`,
        unlocks,
        downloads,
        `${countOf(is("prompt_copy"))} AS prompt_copies`,
      ],
    }),
    tenantEvents(scope, since, resourceRow, {
      select: ["blob2 AS resource_id", `${countOf(is("view"))} AS views`, unlocks, downloads],
      where: `${ON_RESOURCE} AND (${is("view")} OR ${is("unlock")} OR ${is("download")})`,
      groupBy: ["resource_id"],
      orderBy: ["unlocks", "views"],
      limit: resourceLimit,
    }),
    tenantEvents(scope, since, postRow, {
      select: ["blob4 AS platform", "blob5 AS post_id", "SUM(_sample_interval) AS unlocks"],
      where: `${is("unlock")} AND blob5 != ${sqlString("")}`,
      groupBy: ["platform", "post_id"],
      orderBy: ["unlocks"],
      limit: TOP_ROWS,
    }),
    tenantEvents(scope, since, sourceRow, {
      select: ["blob3 AS source", profileViews, resourceViews, unlocks],
      where: `${is("view")} OR ${is("unlock")}`,
      groupBy: ["source"],
    }),
  ]);
  return {
    // No row: nothing happened.
    totals: totals && (totals[0] ?? NO_EVENTS),
    resources,
    posts,
    sources,
  };
}

// Analytics Engine keeps raw events for about 3 months, so /stats reads at most this many UTC days
// from it, today included. Earlier days come from the nightly rollup in stats_daily.
export const EVENT_DAYS = 90;

export function eventsStart(now: Date) {
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() - (EVENT_DAYS - 1));
  return start;
}

const utcDay = (date: Date) => date.toISOString().slice(0, 10);

type Totals = z.infer<typeof totalsRow>;
const addTotals = (a: Totals, b: Totals): Totals => ({
  profile_views: a.profile_views + b.profile_views,
  resource_views: a.resource_views + b.resource_views,
  gate_clicks: a.gate_clicks + b.gate_clicks,
  unlocks: a.unlocks + b.unlocks,
  downloads: a.downloads + b.downloads,
  prompt_copies: a.prompt_copies + b.prompt_copies,
});

// One row per key, `add` putting together the rows that share it.
function addUp<R>(rows: R[], keyOf: (row: R) => string, add: (a: R, b: R) => R) {
  const sums = new Map<string, R>();
  for (const row of rows) {
    const sum = sums.get(keyOf(row));
    sums.set(keyOf(row), sum ? add(sum, row) : row);
  }
  return [...sums.values()];
}
// The workspace's numbers since `since`. With `db`, the days Analytics Engine no longer keeps come
// from stats_daily, added to its own; top posts then cover only its days, as the rollup has no posts.
export async function readStats(scope: TenantScope, since: Date, db?: Db) {
  const start = eventsStart(new Date());
  if (!db || since >= start) return readEvents(scope, since, TOP_ROWS);
  const [recent, older] = await Promise.all([
    readEvents(scope, start, undefined),
    sumStatsDays(scope, db, utcDay(since), utcDay(start)).catch((error: unknown) => {
      logError("reading stats_daily failed", error);
      return null;
    }),
  ]);
  if (!older) return { totals: null, resources: null, posts: recent.posts, sources: null };

  return {
    totals: recent.totals && addTotals(recent.totals, older.totals),
    resources:
      recent.resources &&
      addUp(
        [...recent.resources, ...older.resources],
        (row) => row.resource_id,
        (a, b) => ({
          resource_id: a.resource_id,
          views: a.views + b.views,
          unlocks: a.unlocks + b.unlocks,
          downloads: a.downloads + b.downloads,
        }),
      )
        // oxlint-disable-next-line unicorn/no-array-sort -- addUp returns a new array
        .sort((a, b) => b.unlocks - a.unlocks || b.views - a.views)
        .slice(0, TOP_ROWS),
    posts: recent.posts,
    sources:
      recent.sources &&
      addUp(
        [...recent.sources, ...older.sources],
        (row) => row.source,
        (a, b) => ({
          source: a.source,
          profile_views: a.profile_views + b.profile_views,
          resource_views: a.resource_views + b.resource_views,
          unlocks: a.unlocks + b.unlocks,
        }),
      ),
  };
}

const rollupRow = z.object({
  tenant_id: z.string(),
  resource_id: z.string(),
  source: z.string(),
  views: count,
  gate_clicks: count,
  unlocks: count,
  downloads: count,
  prompt_copies: count,
  emails: count,
});

// More rows than one night of every workspace should have; reaching it is logged.
export const ROLLUP_ROWS = 10_000;
// A cron waits for nobody, so it can wait longer than a page.
const ROLLUP_TIMEOUT_MS = 15_000;

// The nightly rollup only: the UTC day that starts at `day`, of every workspace, per resource and
// source. Null when Analytics Engine cannot say.
export function readRollupDay(scope: PlatformScope, day: Date) {
  return scopedEvents(
    scope,
    day,
    rollupRow,
    {
      select: [
        "index1 AS tenant_id",
        "blob2 AS resource_id",
        "blob3 AS source",
        `${countOf(is("view"))} AS views`,
        `${countOf(is("gate_step_click"))} AS gate_clicks`,
        unlocks,
        downloads,
        `${countOf(is("prompt_copy"))} AS prompt_copies`,
        `${countOf(is("email_captured"))} AS emails`,
      ],
      until: new Date(day.getTime() + 24 * 60 * 60 * 1000),
      groupBy: ["tenant_id", "resource_id", "source"],
      limit: ROLLUP_ROWS,
    },
    { timeoutMs: ROLLUP_TIMEOUT_MS },
  );
}
