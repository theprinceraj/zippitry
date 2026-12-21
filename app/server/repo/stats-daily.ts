// Daily rollups of the events (SPEC §5, §8a): written each night for every workspace, read by
// /stats for the days Analytics Engine no longer keeps.
import { and, eq, gte, lt, ne, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import type { Db } from "../db/client";
import { statsDaily, statsDailyInsertSchema, statsDailyUpdateSchema } from "../db/schema";
import { PLATFORM_SCOPE, type PlatformScope, type TenantScope } from "./scope";
import { scopedTable } from "./scoped";

const statRows = scopedTable(statsDaily, {
  scopeKey: "tenantId",
  insertSchema: statsDailyInsertSchema,
  updateSchema: statsDailyUpdateSchema,
});

export type StatsDayRow = Omit<typeof statsDaily.$inferInsert, "day">;

// D1 takes at most 100 bound values a statement; a row has 10.
const ROWS_PER_INSERT = 9;

// The nightly rollup only: each day's rows, of every workspace, become exactly `rows`, so running
// it again for a day changes nothing. One D1 query for all the days.
export async function replaceStatsDays(
  scope: PlatformScope,
  db: Db,
  days: { day: string; rows: StatsDayRow[] }[],
) {
  if (scope !== PLATFORM_SCOPE) throw new TypeError("replaceStatsDays needs PLATFORM_SCOPE");
  const statements = days.flatMap(({ day, rows }) => {
    const parsed = rows.map((row) => statsDailyInsertSchema.parse({ ...row, day }));
    const inserts = [];
    for (let i = 0; i < parsed.length; i += ROWS_PER_INSERT) {
      inserts.push(db.insert(statsDaily).values(parsed.slice(i, i + ROWS_PER_INSERT)));
    }
    return [db.delete(statsDaily).where(eq(statsDaily.day, day)), ...inserts];
  });
  const [first, ...rest] = statements;
  if (statements.length > 0) await db.batch([first, ...rest]);
}

const total = (value: SQL | SQLiteColumn) =>
  sql<number>`coalesce(sum(${value}), 0)`.mapWith(Number);
const onProfile = sql`${statsDaily.resourceId} = ''`;
const profileViews = total(sql`case when ${onProfile} then ${statsDaily.views} else 0 end`);
const resourceViews = total(sql`case when ${onProfile} then 0 else ${statsDaily.views} end`);

// The workspace's numbers on the days from `from` up to, not including, `to` (YYYY-MM-DD), in the
// shapes app/server/stats.ts reads from Analytics Engine. One D1 query.
export async function sumStatsDays(scope: TenantScope, db: Db, from: string, to: string) {
  const days = and(gte(statsDaily.day, from), lt(statsDaily.day, to));
  const [[totals], resources, sources] = await db.batch([
    statRows.statement(
      scope,
      db,
      {
        profile_views: profileViews,
        resource_views: resourceViews,
        gate_clicks: total(statsDaily.gateClicks),
        unlocks: total(statsDaily.unlocks),
        downloads: total(statsDaily.downloads),
        prompt_copies: total(statsDaily.promptCopies),
      },
      { where: days },
    ),
    statRows.statement(
      scope,
      db,
      {
        resource_id: statsDaily.resourceId,
        views: total(statsDaily.views),
        unlocks: total(statsDaily.unlocks),
        downloads: total(statsDaily.downloads),
      },
      {
        where: and(days, ne(statsDaily.resourceId, "")),
        groupBy: [statsDaily.resourceId],
      },
    ),
    statRows.statement(
      scope,
      db,
      {
        source: statsDaily.source,
        profile_views: profileViews,
        resource_views: resourceViews,
        unlocks: total(statsDaily.unlocks),
      },
      { where: days, groupBy: [statsDaily.source] },
    ),
  ]);
  // Rows Analytics Engine would not give: nothing these lists count.
  return {
    totals,
    resources: resources.filter((r) => r.views + r.unlocks + r.downloads > 0),
    sources: sources.filter((s) => s.profile_views + s.resource_views + s.unlocks > 0),
  };
}
