// The nightly rollup (SPEC §8a): every workspace's events of the last UTC days, per resource and
// source, into stats_daily, because Analytics Engine keeps raw events for only about 3 months.
// Each day is replaced whole, so running again changes nothing; rolling up the day before
// yesterday as well makes up for one night that failed.
import { STAT_SOURCES } from "./db/schema";
import type { Db } from "./db/client";
import { logError } from "./log";
import { PLATFORM_SCOPE } from "./repo/scope";
import { replaceStatsDays, type StatsDayRow } from "./repo/stats-daily";
import { readRollupDay, ROLLUP_ROWS } from "./stats";

// The hourly cron's run at this UTC hour rolls up (workers/app.ts): early, so yesterday is
// complete, and not at 03:00, which queues trial file moves.
export const CRON_ROLLUP_HOUR = 1;
export const ROLLUP_DAYS = 2;

const DAY_MS = 24 * 60 * 60 * 1000;
const isStatSource = (value: string): value is (typeof STAT_SOURCES)[number] =>
  (STAT_SOURCES as readonly string[]).includes(value);

// ROLLUP_DAYS subrequests and one D1 query. A day Analytics Engine cannot say is left as it was;
// the job then fails, after the other days are saved.
export async function rollUpStats(db: Db, at: number) {
  const today = Math.floor(at / DAY_MS) * DAY_MS;
  const starts = Array.from({ length: ROLLUP_DAYS }, (_, i) => new Date(today - (i + 1) * DAY_MS));
  const answers = await Promise.all(starts.map((start) => readRollupDay(PLATFORM_SCOPE, start)));
  const days = starts.flatMap((start, i) => {
    const rows = answers[i];
    if (!rows) return [];
    // A full answer may leave rows out: the day stays as it was rather than lose them.
    if (rows.length >= ROLLUP_ROWS) {
      logError("stats rollup hit its row limit", undefined, { rows: rows.length });
      return [];
    }
    return [
      {
        day: start.toISOString().slice(0, 10),
        rows: rows.flatMap(({ tenant_id, resource_id, source, ...counts }): StatsDayRow[] =>
          // Our own writes always fit; anything else is not a row of ours. A row of only other
          // events (a failed post match) counts nothing here.
          tenant_id && isStatSource(source) && Object.values(counts).some((n) => n > 0)
            ? [
                {
                  tenantId: tenant_id,
                  resourceId: resource_id,
                  source,
                  views: Math.round(counts.views),
                  gateClicks: Math.round(counts.gate_clicks),
                  unlocks: Math.round(counts.unlocks),
                  downloads: Math.round(counts.downloads),
                  promptCopies: Math.round(counts.prompt_copies),
                  emails: Math.round(counts.emails),
                },
              ]
            : [],
        ),
      },
    ];
  });
  await replaceStatsDays(PLATFORM_SCOPE, db, days);
  if (days.length < starts.length) throw new Error("stats rollup could not read every day");
}
