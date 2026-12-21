// Reads our events from Workers Analytics Engine through its SQL API (SPEC §8a). `index1` is the
// tenant id; `blob1` to `blob6` are the event, resource id, source, platform, post id and country.
// Rows are sampled, so a count is SUM(_sample_interval), never COUNT().
import type { z } from "zod";

import { logError } from "./log";

declare global {
  namespace Cloudflare {
    interface Env {
      // Workers secrets (.dev.vars locally); not in wrangler.jsonc, so not generated.
      ANALYTICS_ACCOUNT_ID?: string;
      ANALYTICS_API_TOKEN?: string;
    }
  }
}

type EventsEnv = {
  EVENTS_DATASET?: string;
  ANALYTICS_ACCOUNT_ID?: string;
  ANALYTICS_API_TOKEN?: string;
};

// Short: the pages that show these numbers wait for them.
export const EVENTS_TIMEOUT_MS = 2_000;

// The API has no bound parameters, so every value in the SQL goes through one of these two.
// Ids, event names, platforms and countries need no other characters, so anything else (a quote, a
// backslash) is refused instead of escaped.
export function sqlString(value: string): string {
  if (!/^[\w.:-]{0,200}$/.test(value)) throw new TypeError("Not a value for an events query");
  return `'${value}'`;
}
// In UTC, to the second.
export const sqlTime = (date: Date) =>
  `toDateTime('${date.toISOString().slice(0, 19).replace("T", " ")}')`;

// The rows of the query `build` writes for the dataset, each parsed by `row`; the API sends 64-bit
// numbers as strings, so coerce them. Null when the secrets are missing, and (logged) when the query
// fails, is refused or takes longer than `timeoutMs`. Never throws.
export async function queryEvents<T>(
  env: EventsEnv,
  row: z.ZodType<T>,
  build: (dataset: string) => string,
  timeoutMs = EVENTS_TIMEOUT_MS,
): Promise<T[] | null> {
  const { EVENTS_DATASET, ANALYTICS_ACCOUNT_ID, ANALYTICS_API_TOKEN } = env;
  if (!EVENTS_DATASET || !ANALYTICS_ACCOUNT_ID || !ANALYTICS_API_TOKEN) return null;
  try {
    if (!/^\w+$/.test(EVENTS_DATASET)) throw new TypeError("EVENTS_DATASET is not a dataset name");
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(ANALYTICS_ACCOUNT_ID)}/analytics_engine/sql`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${ANALYTICS_API_TOKEN}` },
        body: build(EVENTS_DATASET),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!res.ok) {
      await res.body?.cancel();
      logError("events query refused", undefined, { status: res.status });
      return null;
    }
    const { data } = await res.json<{ data: unknown }>();
    return row.array().parse(data);
  } catch (error) {
    logError("events query failed", error);
    return null;
  }
}
