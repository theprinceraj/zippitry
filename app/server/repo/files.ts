import { and, asc, eq, inArray, lt, lte, or, type SQL, sql } from "drizzle-orm";

import type { Db } from "../db/client";
import { fileDeletions, fileInsertSchema, files, fileUpdateSchema, tenants } from "../db/schema";
import { type Scope, scopeTenantId, type TenantScope } from "./scope";
import { scopedTable } from "./scoped";

export const fileRows = scopedTable(files, {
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

// A resource's uploaded files, oldest first; uploads in progress and its bundle are left out.
// Trial storage only, like getDownload (app/server/downloads.ts): what is listed can be
// downloaded. `objectKey` is for signing; it does not leave the server.
export const listReadyFiles = (scope: TenantScope, db: Db, resourceId: string) =>
  fileRows.selectFields(
    scope,
    db,
    { id: files.id, name: files.name, size: files.size, objectKey: files.objectKey },
    {
      where: and(
        eq(files.resourceId, resourceId),
        eq(files.kind, "file"),
        eq(files.status, "ready"),
        eq(files.location, "trial"),
      ),
      orderBy: [asc(files.createdAt), asc(files.id)],
    },
  );

// Trial quota (SPEC §6.2). Inserts an `uploading` file and counts its size in one D1 transaction,
// so neither exists without the other, and racing uploads cannot overshoot. Undefined, with
// nothing written, when the workspace is not on trial storage or `quota` has no room. `bundleOf`
// makes it the resource's bundle of those files (bundleFits).
export async function reserveTrialFile(
  scope: TenantScope,
  db: Db,
  values: Pick<
    typeof files.$inferSelect,
    "id" | "resourceId" | "objectKey" | "name" | "size" | "mime"
  >,
  quota: number,
  bundleOf?: string[],
) {
  const tenantId = tenantIdOf(scope);
  // Parsed as every write is (ADR-0003), since this insert does not go through `fileRows`.
  const row = fileInsertSchema.parse({
    ...values,
    tenantId,
    kind: bundleOf ? "bundle" : "file",
  });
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
            kind: sql<"file">`${row.kind}`.as("kind"),
            status: sql<"uploading">`'uploading'`.as("status"),
            createdAt: sql<Date>`${Date.now()}`.as("created_at"),
          })
          .from(tenants)
          .where(
            and(
              eq(tenants.id, tenantId),
              eq(tenants.storageMode, "trial"),
              sql`${tenants.trialBytesUsed} + ${row.size} <= ${quota}`,
              bundleOf && bundleFits(tenantId, values.resourceId, bundleOf),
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

// Holds while `fileIds` are exactly the resource's ready files and it has no bundle row yet, in
// any status. The ids are one JSON parameter: D1 allows 100 bound parameters per query.
function bundleFits(tenantId: string, resourceId: string, fileIds: string[]) {
  const ids = [...new Set(fileIds)];
  const ofResource = sql`${files.tenantId} = ${tenantId} and ${files.resourceId} = ${resourceId}`;
  const ready = sql`select count(*) from ${files} where ${ofResource} and ${files.kind} = 'file' and ${files.status} = 'ready' and ${files.location} = 'trial'`;
  return sql`(${ready}) = ${ids.length}
    and (${ready} and ${files.id} in (select value from json_each(${JSON.stringify(ids)}))) = ${ids.length}
    and not exists (select 1 from ${files} where ${ofResource} and ${files.kind} = 'bundle')`;
}

// The bundle rows of a resource whose file set changes: that of the `file` row `changing` picks.
// They are removed in the same transaction as the change, so a stale zip is never served.
const bundlesOf = (db: Db, changing: SQL | undefined) =>
  and(
    eq(files.kind, "bundle"),
    inArray(
      files.resourceId,
      db
        .select({ id: files.resourceId })
        .from(files)
        .where(and(eq(files.kind, "file"), changing)),
    ),
  );

// The tenant of a file, as a subquery; none unless the file has `status` (when given).
const ownerOf = (id: string, db: Db, status?: "uploading") =>
  db
    .select({ id: files.tenantId })
    .from(files)
    .where(and(eq(files.id, id), status && eq(files.status, status)));

// Confirms an upload: the row becomes `ready` with the real `size`, and the quota moves by the
// difference, in one D1 transaction. Undefined, with nothing changed, when the row is no longer
// `uploading` (so a repeated confirm counts once) or when a larger size has no room in `quota`.
// A file becoming ready outdates the resource's bundle, which is removed as queueDeletions does.
export async function confirmTrialFile(
  scope: TenantScope,
  db: Db,
  file: { id: string; size: number },
  size: number,
  quota: number,
  graceMs: number,
) {
  const tenantId = tenantIdOf(scope);
  const set = fileUpdateSchema.parse({ status: "ready", size });
  const extra = size - file.size;
  const whileUploading = and(
    eq(tenants.id, tenantId),
    inArray(tenants.id, ownerOf(file.id, db, "uploading")),
  );
  // Read after the quota moved.
  const becomesReady = and(
    eq(files.tenantId, tenantId),
    eq(files.id, file.id),
    eq(files.status, "uploading"),
    extra > 0
      ? inArray(
          files.tenantId,
          db
            .select({ id: tenants.id })
            .from(tenants)
            .where(and(eq(tenants.id, tenantId), lte(tenants.trialBytesUsed, quota))),
        )
      : undefined,
  );
  const [, , , ready] = await db.batch([
    db
      .update(tenants)
      .set({ trialBytesUsed: sql`max(0, ${tenants.trialBytesUsed} + ${extra})` })
      .where(whileUploading),
    ...deletionMoves(scope, db, graceMs, bundlesOf(db, becomesReady)),
    db.update(files).set(set).where(becomesReady).returning(),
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

// How long after signing an upload may still write its object: the URL's TTL plus a wide margin,
// because R2 checks the expiry when a PUT starts and a slow one ends later. Until then a removed
// file keeps its reservation, and an unconfirmed upload is not swept.
export const UPLOAD_GRACE_MS = 60 * 60 * 1000;

// D1 allows 100 bound parameters per query; releasing a batch binds each id twice.
export const DELETION_BATCH_SIZE = 25;

// Moves trial files to `file_deletions` in one D1 transaction: they leave the creator's list at
// once, while their bytes stay reserved until the object is gone. `graceMs` counts from the
// file's creation. Returns how many files moved.
export async function queueDeletions(
  scope: Scope,
  db: Db,
  graceMs: number,
  filter: SQL | undefined,
) {
  const [, deleted] = await db.batch(deletionMoves(scope, db, graceMs, filter));
  return deleted.meta.changes;
}

// Its two statements, to run in one batch.
export function deletionMoves(scope: Scope, db: Db, graceMs: number, filter: SQL | undefined) {
  const tenantId = scopeTenantId(scope);
  const where = and(
    tenantId === null ? undefined : eq(files.tenantId, tenantId),
    eq(files.location, "trial"),
    filter,
  );
  return [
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
  ] as const;
}

// Removing a ready file takes the resource's bundle with it.
export const queueFileDeletion = (scope: TenantScope, db: Db, id: string, graceMs: number) =>
  queueDeletions(
    scope,
    db,
    graceMs,
    or(eq(files.id, id), bundlesOf(db, and(eq(files.id, id), eq(files.status, "ready")))),
  );

// The same, but only while it is still `uploading`.
export const queueUploadDeletion = (scope: TenantScope, db: Db, id: string, graceMs: number) =>
  queueDeletions(scope, db, graceMs, and(eq(files.id, id), eq(files.status, "uploading")));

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
