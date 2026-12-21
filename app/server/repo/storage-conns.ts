import { and, asc, eq, exists, inArray, notExists, or, type SQL, sql } from "drizzle-orm";

import type { Db } from "../db/client";
import {
  fileDeletions,
  files,
  storageConnInsertSchema,
  storageConns,
  storageConnUpdateSchema,
  tenants,
} from "../db/schema";
import { fileRows } from "./files";
import { type PlatformScope, scopeTenantId, type TenantScope } from "./scope";
import { scopedTable } from "./scoped";

const connRows = scopedTable(storageConns, {
  scopeKey: "tenantId",
  insertSchema: storageConnInsertSchema,
  updateSchema: storageConnUpdateSchema,
});

// The workspace's connection, or undefined. Holds the encrypted secret: pick fields before
// returning any of it to the browser.
export async function getStorageConn(scope: TenantScope, db: Db) {
  const rows = await connRows.select(scope, db, { limit: 1 });
  return rows.at(0);
}

// Whether the workspace has files in its own bucket, which then cannot be swapped for another.
export async function hasByoFiles(scope: TenantScope, db: Db) {
  const rows = await fileRows.selectFields(
    scope,
    db,
    { id: files.id },
    { where: eq(files.location, "byo"), limit: 1 },
  );
  return rows.length > 0;
}

// Saves a checked connection, replacing `previous`, the row read before connecting, and sends new
// uploads to its bucket. False, with nothing changed, when that row is no longer the stored one
// (another connect finished first), or when it points at another account or bucket that now holds
// files. Decided in one transaction. Deletions still waiting in a bucket that is swapped out are
// dropped, since its key goes with the old row.
export async function saveStorageConn(
  scope: TenantScope,
  db: Db,
  values: Pick<
    typeof storageConns.$inferInsert,
    "cfAccountId" | "bucket" | "accessKeyId" | "secretCt" | "secretIv" | "keyVersion"
  >,
  previous: typeof storageConns.$inferSelect | undefined,
): Promise<boolean> {
  const tenantId = scopeTenantId(scope);
  if (tenantId === null) throw new TypeError("needs a tenant scope");
  // Parsed as every write is (ADR-0003), since an upsert does not go through `connRows`.
  const row = storageConnInsertSchema.parse({
    ...values,
    tenantId,
    status: "ok",
    lastCheckedAt: new Date(),
    lastError: null,
  });
  // Every write has a new random IV, so it tells one version of the row from another.
  const unchanged = previous ? eq(storageConns.secretIv, previous.secretIv) : sql`0`;
  const sameBucket = and(
    eq(storageConns.cfAccountId, row.cfAccountId),
    eq(storageConns.bucket, row.bucket),
  );
  const noFiles = notExists(
    db
      .select({ one: sql`1` })
      .from(files)
      .where(and(eq(files.tenantId, tenantId), eq(files.location, "byo"))),
  );
  const stored = (condition: SQL | undefined) =>
    exists(
      db
        .select({ one: sql`1` })
        .from(storageConns)
        .where(and(eq(storageConns.tenantId, tenantId), condition)),
    );
  const [, saved] = await db.batch([
    db
      .delete(fileDeletions)
      .where(
        and(
          eq(fileDeletions.tenantId, tenantId),
          eq(fileDeletions.location, "byo"),
          noFiles,
          stored(and(unchanged, sql`not (${sameBucket})`)),
        ),
      ),
    db
      .insert(storageConns)
      .values(row)
      .onConflictDoUpdate({
        target: storageConns.tenantId,
        set: row,
        setWhere: and(unchanged, or(sameBucket, noFiles)),
      })
      .returning({ tenantId: storageConns.tenantId }),
    // Only if the row above was written.
    db
      .update(tenants)
      .set({ storageMode: "byo" })
      .where(and(eq(tenants.id, tenantId), stored(eq(storageConns.secretIv, values.secretIv)))),
  ]);
  return saved.length > 0;
}

// The health check's next connections (SPEC §6.4): those checked longest ago first. Not those
// whose files are being moved, which the move itself looks after.
const CHECKED_STATUSES = ["ok", "broken"] as const;

export const listConnsToCheck = (_scope: PlatformScope, db: Db, limit: number) =>
  db
    .select()
    .from(storageConns)
    .where(inArray(storageConns.status, CHECKED_STATUSES))
    .orderBy(asc(storageConns.lastCheckedAt))
    .limit(limit);

// `refused` is what the bucket's refusal was (it is then broken), null when it answered (ok again),
// undefined when that is not known (only the time is kept). Each row is written only while it is
// still the one checked (`secretIv`) and not being moved. One D1 query for all of them.
export type ConnCheck = {
  tenantId: string;
  secretIv: string;
  checkedAt: Date;
  refused: string | null | undefined;
};

export async function recordConnChecks(_scope: PlatformScope, db: Db, checks: ConnCheck[]) {
  const [first, ...rest] = checks.map(({ tenantId, secretIv, checkedAt, refused }) => {
    const set = storageConnUpdateSchema.parse({
      lastCheckedAt: checkedAt,
      ...(refused !== undefined && {
        status: refused === null ? "ok" : "broken",
        lastError: refused,
      }),
    });
    return db
      .update(storageConns)
      .set(set)
      .where(
        and(
          eq(storageConns.tenantId, tenantId),
          eq(storageConns.secretIv, secretIv),
          inArray(storageConns.status, CHECKED_STATUSES),
        ),
      );
  });
  if (checks.length > 0) await db.batch([first, ...rest]);
}
