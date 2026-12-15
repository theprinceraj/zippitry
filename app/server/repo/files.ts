import { and, asc, eq, inArray, lt, lte, type SQL, sql } from "drizzle-orm";

import type { Db } from "../db/client";
import { fileDeletions, fileInsertSchema, files, fileUpdateSchema, tenants } from "../db/schema";
import { type Scope, scopeTenantId, type TenantScope } from "./scope";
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

// Trial quota (SPEC §6.2). Inserts an `uploading` file and counts its size in one D1 transaction,
// so neither exists without the other, and racing uploads cannot overshoot. Undefined, with
// nothing written, when the workspace is not on trial storage or `quota` has no room.
export async function reserveTrialFile(
  scope: TenantScope,
  db: Db,
  values: Omit<typeof files.$inferInsert, "tenantId" | "location" | "status" | "createdAt"> & {
    id: string;
  },
  quota: number,
) {
  const tenantId = tenantIdOf(scope);
  // Parsed as every write is (ADR-0003), since this insert does not go through `fileRows`.
  const row = fileInsertSchema.parse({ ...values, tenantId });
  const [inserted] = await db.batch([
    db
      .insert(files)
      .select(
        db
          .select({
            id: sql<string>`${values.id}`.as("id"),
            tenantId: tenants.id,
            resourceId: sql<string>`${row.resourceId}`.as("resource_id"),
            location: sql<"trial">`'trial'`.as("location"),
            objectKey: sql<string>`${row.objectKey}`.as("object_key"),
            name: sql<string>`${row.name}`.as("name"),
            size: sql<number>`${row.size}`.as("size"),
            mime: sql<string>`${row.mime}`.as("mime"),
            kind: sql<"file">`${row.kind ?? "file"}`.as("kind"),
            status: sql<"uploading">`'uploading'`.as("status"),
            createdAt: sql<Date>`${Date.now()}`.as("created_at"),
          })
          .from(tenants)
          .where(
            and(
              eq(tenants.id, tenantId),
              eq(tenants.storageMode, "trial"),
              sql`${tenants.trialBytesUsed} + ${row.size} <= ${quota}`,
            ),
          ),
      )
      .returning(),
    // The id is new, so the row exists only if the insert above wrote it.
    db
      .update(tenants)
      .set({ trialBytesUsed: sql`${tenants.trialBytesUsed} + ${row.size}` })
      .where(and(eq(tenants.id, tenantId), inArray(tenants.id, ownerOf(values.id, db)))),
  ]);
  return inserted.at(0);
}

// The tenant of a file, as a subquery; none unless the file has `status` (when given).
const ownerOf = (id: string, db: Db, status?: "uploading") =>
  db
    .select({ id: files.tenantId })
    .from(files)
    .where(and(eq(files.id, id), status && eq(files.status, status)));

// Confirms an upload: the row becomes `ready` with the real `size`, and the quota moves by the
// difference, in one D1 transaction. Undefined, with nothing changed, when the row is no longer
// `uploading` (so a repeated confirm counts once) or when a larger size has no room in `quota`.
export async function confirmTrialFile(
  scope: TenantScope,
  db: Db,
  file: { id: string; size: number },
  size: number,
  quota: number,
) {
  const tenantId = tenantIdOf(scope);
  const set = fileUpdateSchema.parse({ status: "ready", size });
  const extra = size - file.size;
  const uploading = and(
    eq(files.tenantId, tenantId),
    eq(files.id, file.id),
    eq(files.status, "uploading"),
  );
  const whileUploading = and(
    eq(tenants.id, tenantId),
    inArray(tenants.id, ownerOf(file.id, db, "uploading")),
  );
  const [, ready] = await db.batch([
    db
      .update(tenants)
      .set({ trialBytesUsed: sql`max(0, ${tenants.trialBytesUsed} + ${extra})` })
      .where(whileUploading),
    db
      .update(files)
      .set(set)
      .where(
        and(
          uploading,
          extra > 0
            ? inArray(
                files.tenantId,
                db
                  .select({ id: tenants.id })
                  .from(tenants)
                  .where(and(eq(tenants.id, tenantId), lte(tenants.trialBytesUsed, quota))),
              )
            : undefined,
        ),
      )
      .returning(),
    // Still uploading: it did not fit, so the first statement is undone.
    db
      .update(tenants)
      .set({ trialBytesUsed: sql`${tenants.trialBytesUsed} - ${extra}` })
      .where(whileUploading),
  ]);
  return ready.at(0);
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
// file's creation. Returns how many files moved.
async function queueDeletions(scope: Scope, db: Db, graceMs: number, filter: SQL | undefined) {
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
          size: files.size,
          deleteAfter: sql<Date>`${files.createdAt} + ${graceMs}`.as("delete_after"),
        })
        .from(files)
        .where(where),
    ),
    db.delete(files).where(where),
  ]);
  return deleted.meta.changes;
}

export const queueFileDeletion = (scope: TenantScope, db: Db, id: string, graceMs: number) =>
  queueDeletions(scope, db, graceMs, eq(files.id, id));

// The same, but only while it is still `uploading`.
export const queueUploadDeletion = (scope: TenantScope, db: Db, id: string, graceMs: number) =>
  queueDeletions(scope, db, graceMs, and(eq(files.id, id), eq(files.status, "uploading")));

export const queueResourceFileDeletions = (
  scope: TenantScope,
  db: Db,
  resourceId: string,
  graceMs: number,
) => queueDeletions(scope, db, graceMs, eq(files.resourceId, resourceId));

// One batch of the scope's uploads still `uploading` `graceMs` after they were signed.
export function queueStaleUploads(scope: Scope, db: Db, now: number, graceMs: number) {
  const tenantId = scopeTenantId(scope);
  const stale = db
    .select({ id: files.id })
    .from(files)
    .where(
      and(
        tenantId === null ? undefined : eq(files.tenantId, tenantId),
        eq(files.status, "uploading"),
        eq(files.location, "trial"),
        lt(files.createdAt, new Date(now - graceMs)),
      ),
    )
    .orderBy(asc(files.id))
    .limit(DELETION_BATCH_SIZE);
  return queueDeletions(scope, db, graceMs, inArray(files.id, stale));
}

// One batch of deletions due at `now`, longest due first.
export function listDueDeletions(scope: Scope, db: Db, now: number) {
  const tenantId = scopeTenantId(scope);
  return db
    .select({ id: fileDeletions.id, objectKey: fileDeletions.objectKey })
    .from(fileDeletions)
    .where(
      and(
        tenantId === null ? undefined : eq(fileDeletions.tenantId, tenantId),
        lte(fileDeletions.deleteAfter, new Date(now)),
      ),
    )
    .orderBy(asc(fileDeletions.deleteAfter), asc(fileDeletions.id))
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

// R2 refused these: they are due again at `until`, behind what is due already, so a batch that
// keeps failing does not hold up the others.
export async function postponeDeletions(scope: Scope, db: Db, ids: string[], until: number) {
  const tenantId = scopeTenantId(scope);
  await db
    .update(fileDeletions)
    .set({ deleteAfter: new Date(until) })
    .where(
      and(
        tenantId === null ? undefined : eq(fileDeletions.tenantId, tenantId),
        inArray(fileDeletions.id, ids),
      ),
    );
}
