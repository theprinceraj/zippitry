import { and, eq, notExists, or, sql } from "drizzle-orm";

import type { Db } from "../db/client";
import {
  files,
  storageConnInsertSchema,
  storageConns,
  storageConnUpdateSchema,
} from "../db/schema";
import { fileRows } from "./files";
import { scopeTenantId, type TenantScope } from "./scope";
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

// Saves a checked connection, replacing `previous`, the row read before connecting. False, with
// nothing written, when that row is no longer the stored one (another connect finished first), or
// when it points at another account or bucket that now holds files. Decided in one statement.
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
  const saved = await db
    .insert(storageConns)
    .values(row)
    .onConflictDoUpdate({
      target: storageConns.tenantId,
      set: row,
      setWhere: and(
        // Every write has a new random IV, so it tells one version of the row from another.
        previous ? eq(storageConns.secretIv, previous.secretIv) : sql`0`,
        or(
          and(eq(storageConns.cfAccountId, row.cfAccountId), eq(storageConns.bucket, row.bucket)),
          notExists(
            db
              .select({ one: sql`1` })
              .from(files)
              .where(and(eq(files.tenantId, tenantId), eq(files.location, "byo"))),
          ),
        ),
      ),
    })
    .returning({ tenantId: storageConns.tenantId });
  return saved.length > 0;
}
