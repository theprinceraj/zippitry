import { and, asc, eq, gt, inArray, lt, lte, type SQL, sql } from "drizzle-orm";

import type { Db } from "../db/client";
import { fileDeletions, fileInsertSchema, files, fileUpdateSchema, tenants } from "../db/schema";
import { type PlatformScope, type Scope, scopeTenantId, type TenantScope } from "./scope";
import { scopedTable } from "./scoped";

const fileRows = scopedTable(files, {
  scopeKey: "tenantId",
  insertSchema: fileInsertSchema,
  updateSchema: fileUpdateSchema,
});

export const createFile = async (
  scope: TenantScope,
  db: Db,
  values: Parameters<typeof fileRows.insert>[2],
) => (await fileRows.insert(scope, db, values))[0];

export async function getFile(scope: TenantScope, db: Db, id: string) {
  const [row] = await fileRows.select(scope, db, { where: eq(files.id, id), limit: 1 });
  return row;
}

// A resource's uploaded files, oldest first; uploads still in progress are left out. Trial storage
// only, like getDownload (app/server/downloads.ts): what is listed can be downloaded.
export const listReadyFiles = (scope: TenantScope, db: Db, resourceId: string) =>
  fileRows.selectFields(
    scope,
    db,
    { id: files.id, name: files.name, size: files.size },
    {
      where: and(
        eq(files.resourceId, resourceId),
        eq(files.status, "ready"),
        eq(files.location, "trial"),
      ),
      orderBy: [asc(files.createdAt), asc(files.id)],
    },
  );

// Only an `uploading` row becomes ready, so a repeated confirm changes nothing.
export async function markFileReady(scope: TenantScope, db: Db, id: string, size: number) {
  const [row] = await fileRows.update(
    scope,
    db,
    { status: "ready", size },
    and(eq(files.id, id), eq(files.status, "uploading")),
  );
  return row;
}

export async function deleteFile(scope: TenantScope, db: Db, id: string) {
  const [row] = await fileRows.delete(scope, db, eq(files.id, id));
  return row;
}

// Trial quota (SPEC §6.2). One conditional UPDATE, so racing uploads cannot overshoot: false
// when the workspace is not on trial storage or `bytes` would take it past `quota`.
export async function reserveTrialBytes(scope: TenantScope, db: Db, bytes: number, quota: number) {
  const rows = await db
    .update(tenants)
    .set({ trialBytesUsed: sql`${tenants.trialBytesUsed} + ${bytes}` })
    .where(
      and(
        eq(tenants.id, tenantIdOf(scope)),
        eq(tenants.storageMode, "trial"),
        sql`${tenants.trialBytesUsed} + ${bytes} <= ${quota}`,
      ),
    )
    .returning({ id: tenants.id });
  return rows.length === 1;
}

// Gives back reserved bytes; never below zero.
export async function releaseTrialBytes(scope: TenantScope, db: Db, bytes: number) {
  await db
    .update(tenants)
    .set({ trialBytesUsed: sql`max(0, ${tenants.trialBytesUsed} - ${bytes})` })
    .where(eq(tenants.id, tenantIdOf(scope)));
}

function tenantIdOf(scope: TenantScope) {
  const id = scopeTenantId(scope);
  if (id === null) throw new TypeError("needs a tenant scope");
  return id;
}

// D1 allows 100 bound parameters per query; releasing a batch binds each id twice.
export const DELETION_BATCH_SIZE = 25;

// Moves trial files to `file_deletions` in one D1 transaction: they leave the creator's list at
// once, while their bytes stay reserved until the object is gone. `graceMs` counts from the
// file's creation. `reserved` is the size to give back later, when it is not the row's.
// Returns how many files moved.
async function queueDeletions(
  scope: Scope,
  db: Db,
  graceMs: number,
  filter: SQL | undefined,
  reserved?: number,
) {
  const tenantId = scopeTenantId(scope);
  const where = and(
    tenantId === null ? undefined : eq(files.tenantId, tenantId),
    eq(files.location, "trial"),
    filter,
  );
  const [, deleted] = await db.batch([
    db.insert(fileDeletions).select(
      db
        .select({
          id: files.id,
          tenantId: files.tenantId,
          objectKey: files.objectKey,
          size: (reserved === undefined ? sql<number>`${files.size}` : sql<number>`${reserved}`).as(
            "size",
          ),
          deleteAfter: sql<Date>`${files.createdAt} + ${graceMs}`.as("delete_after"),
        })
        .from(files)
        .where(where),
    ),
    db.delete(files).where(where),
  ]);
  return deleted.meta.changes;
}

export const queueFileDeletion = (
  scope: TenantScope,
  db: Db,
  id: string,
  graceMs: number,
  reserved?: number,
) => queueDeletions(scope, db, graceMs, eq(files.id, id), reserved);

export const queueResourceFileDeletions = (
  scope: TenantScope,
  db: Db,
  resourceId: string,
  graceMs: number,
) => queueDeletions(scope, db, graceMs, eq(files.resourceId, resourceId));

// The daily cron: one batch of uploads still `uploading` `graceMs` after they were signed.
export function queueStaleUploads(scope: PlatformScope, db: Db, now: number, graceMs: number) {
  const stale = db
    .select({ id: files.id })
    .from(files)
    .where(
      and(
        eq(files.status, "uploading"),
        eq(files.location, "trial"),
        lt(files.createdAt, new Date(now - graceMs)),
      ),
    )
    .orderBy(asc(files.id))
    .limit(DELETION_BATCH_SIZE);
  return queueDeletions(scope, db, graceMs, inArray(files.id, stale));
}

// One batch of deletions due at `now`, by id, after the id `after`.
export function listDueDeletions(scope: Scope, db: Db, now: number, after: string) {
  const tenantId = scopeTenantId(scope);
  return db
    .select({ id: fileDeletions.id, objectKey: fileDeletions.objectKey })
    .from(fileDeletions)
    .where(
      and(
        tenantId === null ? undefined : eq(fileDeletions.tenantId, tenantId),
        lte(fileDeletions.deleteAfter, new Date(now)),
        gt(fileDeletions.id, after),
      ),
    )
    .orderBy(asc(fileDeletions.id))
    .limit(DELETION_BATCH_SIZE);
}

// After their objects are gone: gives the bytes back and drops the records in one D1
// transaction, so of two racing runs only the one that still finds a record releases it.
export async function finishDeletions(scope: Scope, db: Db, ids: string[]) {
  const tenantId = scopeTenantId(scope);
  const done = and(
    tenantId === null ? undefined : eq(fileDeletions.tenantId, tenantId),
    inArray(fileDeletions.id, ids),
  );
  await db.batch([
    db
      .update(tenants)
      .set({
        trialBytesUsed: sql`max(0, ${tenants.trialBytesUsed} - coalesce((select sum(${fileDeletions.size}) from ${fileDeletions} where ${fileDeletions.tenantId} = ${tenants.id} and ${done}), 0))`,
      })
      .where(
        inArray(
          tenants.id,
          db.select({ id: fileDeletions.tenantId }).from(fileDeletions).where(done),
        ),
      ),
    db.delete(fileDeletions).where(done),
  ]);
}
