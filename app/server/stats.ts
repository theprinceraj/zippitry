// The numbers of /stats (SPEC §8a): one workspace's events since a moment, read from Analytics
// Engine. Each part is null when it is not available, whatever happened to the others.
import { env } from "cloudflare:workers";
import { z } from "zod";

import { SOCIAL_PLATFORMS } from "./db/schema";
import type { TrackedEvent } from "./events";
import { queryEvents, sqlString, sqlTime } from "./events-query";
import { scopeTenantId, type TenantScope } from "./repo/scope";

const TOP_ROWS = 10;

const count = z.coerce.number();
const is = (event: TrackedEvent["event"]) => `blob1 = ${sqlString(event)}`;
const ON_RESOURCE = `blob2 != ${sqlString("")}`;
// Rows are sampled, so each one counts for `_sample_interval` events.
const countOf = (condition: string) => `SUM(if(${condition}, _sample_interval, 0))`;

type Query = {
  select: string[];
  where?: string;
  // GROUP BY, ORDER BY and LIMIT.
  rest?: string;
};

// The only way this module reads events: it adds the tenant filter, so no query goes without it.
// `where` is bracketed, as an OR in it would otherwise get around that filter.
export function tenantEvents<T>(
  scope: TenantScope,
  since: Date,
  row: z.ZodType<T>,
  { select, where, rest = "" }: Query,
) {
  return queryEvents(env, row, (dataset) => {
    const tenantId = scopeTenantId(scope);
    if (tenantId === null) throw new TypeError("tenantEvents needs a tenant scope");
    return `SELECT ${select.join(", ")} FROM ${dataset} WHERE index1 = ${sqlString(tenantId)} AND timestamp >= ${sqlTime(since)}${where ? ` AND (${where})` : ""} ${rest}`.trim();
  });
}

const totalsRow = z.object({
  profile_views: count,
  resource_views: count,
  gate_clicks: count,
  unlocks: count,
  downloads: count,
  prompt_copies: count,
});
const NO_EVENTS: z.infer<typeof totalsRow> = {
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

export async function readStats(scope: TenantScope, since: Date) {
  const profileViews = `${countOf(`${is("view")} AND NOT (${ON_RESOURCE})`)} AS profile_views`;
  const resourceViews = `${countOf(`${is("view")} AND ${ON_RESOURCE}`)} AS resource_views`;
  const unlocks = `${countOf(is("unlock"))} AS unlocks`;
  const downloads = `${countOf(is("download"))} AS downloads`;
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
      rest: `GROUP BY resource_id ORDER BY unlocks DESC, views DESC LIMIT ${TOP_ROWS}`,
    }),
    tenantEvents(scope, since, postRow, {
      select: ["blob4 AS platform", "blob5 AS post_id", "SUM(_sample_interval) AS unlocks"],
      where: `${is("unlock")} AND blob5 != ${sqlString("")}`,
      rest: `GROUP BY platform, post_id ORDER BY unlocks DESC LIMIT ${TOP_ROWS}`,
    }),
    tenantEvents(scope, since, sourceRow, {
      select: ["blob3 AS source", profileViews, resourceViews, unlocks],
      where: `${is("view")} OR ${is("unlock")}`,
      rest: "GROUP BY source",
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
