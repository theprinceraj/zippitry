import {
  and,
  asc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  min,
  or,
  type SQL,
  sql,
} from "drizzle-orm";

import type { Db } from "../db/client";
import { uuidv7 } from "../db/ids";
import {
  fileDeletions,
  fileInsertSchema,
  type FileLocation,
  files,
  fileUpdateSchema,
  resources,
  storageConns,
  tenants,
} from "../db/schema";
import {
  assertPlatform,
  type PlatformScope,
  type Scope,
  scopeTenantId,
  type TenantScope,
} from "./scope";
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
// `location` and `objectKey` are for signing; they do not leave the server.
export const listReadyFiles = (scope: TenantScope, db: Db, resourceId: string) =>
  fileRows.selectFields(
    scope,
    db,
    {
      id: files.id,
      name: files.name,
      size: files.size,
      location: files.location,
      objectKey: files.objectKey,
    },
    {
      where: and(
        eq(files.resourceId, resourceId),
        eq(files.kind, "file"),
        eq(files.status, "ready"),
      ),
      orderBy: [asc(files.createdAt), asc(files.id)],
    },
  );

// A resource's uploaded images (SPEC §6.3), for image blocks; never listed or zipped as files.
// `ready` only, so nothing is shown or signed before its upload is confirmed.
export const listReadyMedia = (scope: TenantScope, db: Db, resourceId: string) =>
  fileRows.selectFields(
    scope,
    db,
    { id: files.id, location: files.location, objectKey: files.objectKey, mime: files.mime },
    {
      where: and(
        eq(files.resourceId, resourceId),
        eq(files.kind, "media"),
        eq(files.status, "ready"),
      ),
    },
  );

// Where a new upload goes, and what must still hold when its row is inserted: room in the trial
// quota, or the connection whose bucket the upload was signed for.
export type UploadTarget =
  | { location: "trial"; quota: number }
  | { location: "byo"; cfAccountId: string; bucket: string };

// Inserts an `uploading` file. For trial storage its size is counted in the same D1 transaction
// (SPEC §6.2), so neither exists without the other, and racing uploads cannot overshoot.
// Undefined, with nothing written, when the workspace does not store there or `target` does not
// hold. `bundleOf` makes it the resource's bundle of those files (bundleFits).
export async function reserveFile(
  scope: TenantScope,
  db: Db,
  values: Pick<
    typeof files.$inferSelect,
    "id" | "resourceId" | "objectKey" | "name" | "size" | "mime" | "uploadId"
  > & { kind?: "file" | "media" },
  target: UploadTarget,
  bundleOf?: string[],
) {
  const tenantId = tenantIdOf(scope);
  // Parsed as every write is (ADR-0003), since this insert does not go through `fileRows`.
  const row = fileInsertSchema.parse({
    ...values,
    tenantId,
    location: target.location,
    kind: bundleOf ? "bundle" : (values.kind ?? "file"),
  });
  const fits =
    target.location === "trial"
      ? sql`${tenants.trialBytesUsed} + ${row.size} <= ${target.quota}`
      : exists(
          db
            .select({ one: sql`1` })
            .from(storageConns)
            .where(
              and(
                eq(storageConns.tenantId, tenantId),
                eq(storageConns.cfAccountId, target.cfAccountId),
                eq(storageConns.bucket, target.bucket),
              ),
            ),
        );
  const [inserted] = await db.batch([
    db
      .insert(files)
      .select(
        db
          .select({
            id: sql<string>`${values.id}`.as("id"),
            tenantId: tenants.id,
            resourceId: sql<string>`${row.resourceId}`.as("resource_id"),
            location: sql<FileLocation>`${target.location}`.as("location"),
            objectKey: sql<string>`${row.objectKey}`.as("object_key"),
            name: sql<string>`${row.name}`.as("name"),
            size: sql<number>`${row.size}`.as("size"),
            mime: sql<string>`${row.mime}`.as("mime"),
            kind: sql<"file" | "media">`${row.kind}`.as("kind"),
            status: sql<"uploading">`'uploading'`.as("status"),
            uploadId: sql<string | null>`${values.uploadId}`.as("upload_id"),
            createdAt: sql<Date>`${Date.now()}`.as("created_at"),
            missingAt: sql<Date | null>`null`.as("missing_at"),
            unusedSince: sql<Date | null>`null`.as("unused_since"),
          })
          .from(tenants)
          .where(
            and(
              eq(tenants.id, tenantId),
              eq(tenants.storageMode, target.location),
              fits,
              bundleOf && bundleFits(tenantId, values.resourceId, bundleOf),
            ),
          ),
      )
      .returning(),
    // The id is new, so the row exists only if the insert above wrote it.
    db
      .update(tenants)
      .set({ trialBytesUsed: sql`${tenants.trialBytesUsed} + ${row.size}` })
      .where(and(eq(tenants.id, tenantId), inArray(tenants.id, trialOwnerOf(values.id, db)))),
  ]);
  return inserted.at(0);
}

// Holds while `fileIds` are exactly the resource's ready files and it has no bundle row yet, in
// any status. The ids are one JSON parameter: D1 allows 100 bound parameters per query.
function bundleFits(tenantId: string, resourceId: string, fileIds: string[]) {
  const ids = [...new Set(fileIds)];
  const ofResource = sql`${files.tenantId} = ${tenantId} and ${files.resourceId} = ${resourceId}`;
  const ready = sql`select count(*) from ${files} where ${ofResource} and ${files.kind} = 'file' and ${files.status} = 'ready'`;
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

// The tenant of a trial file, as a subquery; none unless the file has `status` (when given). Only
// trial files count toward the quota.
const trialOwnerOf = (id: string, db: Db, status?: "uploading") =>
  db
    .select({ id: files.tenantId })
    .from(files)
    .where(and(eq(files.id, id), eq(files.location, "trial"), status && eq(files.status, status)));

// Confirms an upload: the row becomes `ready` with the real `size`, and for a trial file the quota
// moves by the difference, in one D1 transaction. Undefined, with nothing changed, when the row is
// no longer `uploading` (so a repeated confirm counts once) or when a larger size of a trial file
// has no room in `quota`. A file becoming ready outdates the resource's bundle, which is removed as queueDeletions does.
export async function confirmFile(
  scope: TenantScope,
  db: Db,
  file: { id: string; size: number; location: FileLocation },
  size: number,
  quota: number,
  graceMs: number,
) {
  const tenantId = tenantIdOf(scope);
  const set = fileUpdateSchema.parse({ status: "ready", size });
  const extra = size - file.size;
  const whileUploading = and(
    eq(tenants.id, tenantId),
    inArray(tenants.id, trialOwnerOf(file.id, db, "uploading")),
  );
  // Read after the quota moved.
  const becomesReady = and(
    eq(files.tenantId, tenantId),
    eq(files.id, file.id),
    eq(files.status, "uploading"),
    extra > 0 && file.location === "trial"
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

// How long an uploaded image no saved document uses is kept, so undo can bring it back (SPEC §6.3).
export const MEDIA_UNUSED_MS = 3 * 60 * 60 * 1000;

// D1 allows 100 bound parameters per query; releasing a batch binds each id twice.
export const DELETION_BATCH_SIZE = 25;

// Moves files to `file_deletions` in one D1 transaction: they leave the creator's list at once,
// while a trial file's bytes stay reserved until the object is gone. `graceMs` counts from the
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
  const where = and(tenantId === null ? undefined : eq(files.tenantId, tenantId), filter);
  return [
    db.insert(fileDeletions).select(
      db
        .select({
          id: files.id,
          tenantId: files.tenantId,
          location: files.location,
          objectKey: files.objectKey,
          uploadId: files.uploadId,
          size: files.size,
          deleteAfter: sql<Date>`${files.createdAt} + ${graceMs}`.as("delete_after"),
          attempts: sql<number>`0`.as("attempts"),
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

// Uploads started before `single`, or before `multipart` if they go up in parts, which take longer.
export const startedBefore = (single: Date, multipart: Date) =>
  or(and(isNull(files.uploadId), lt(files.createdAt, single)), lt(files.createdAt, multipart));

// One batch of the scope's uploads still `uploading` `graceMs` after they were signed, or
// `multipartMs` for one in parts.
export function queueStaleUploads(
  scope: Scope,
  db: Db,
  now: number,
  graceMs: number,
  multipartMs: number,
) {
  const tenantId = scopeTenantId(scope);
  const stale = db
    .select({ id: files.id })
    .from(files)
    .where(
      and(
        tenantId === null ? undefined : eq(files.tenantId, tenantId),
        eq(files.status, "uploading"),
        startedBefore(new Date(now - graceMs), new Date(now - multipartMs)),
      ),
    )
    .orderBy(asc(files.id))
    .limit(DELETION_BATCH_SIZE);
  return queueDeletions(scope, db, graceMs, inArray(files.id, stale));
}

// The hourly sweep's batch of uploaded images unused for MEDIA_UNUSED_MS (SPEC §6.3): stamped so
// by a save, or never in a saved document (a tab closed after uploading). One query.
export function queueUnusedMedia(scope: PlatformScope, db: Db, now: number) {
  const before = new Date(now - MEDIA_UNUSED_MS);
  const used = sql`select 1 from ${resources}, json_tree(${resources.blocks}) as t where ${resources.id} = ${files.resourceId} and t.key = 'fileId' and t.value = ${files.id}`;
  const unused = db
    .select({ id: files.id })
    .from(files)
    .where(
      and(
        eq(files.kind, "media"),
        eq(files.status, "ready"),
        or(
          lt(files.unusedSince, before),
          and(isNull(files.unusedSince), lt(files.createdAt, before), sql`not exists (${used})`),
        ),
      ),
    )
    .orderBy(asc(files.id))
    .limit(DELETION_BATCH_SIZE);
  return queueDeletions(scope, db, UPLOAD_GRACE_MS, inArray(files.id, unused));
}

// One batch of one location's deletions due at `now`, longest due first. `limit` one more than a
// batch tells whether more are due.
export function listDueDeletions(
  scope: Scope,
  db: Db,
  location: FileLocation,
  now: number,
  limit = DELETION_BATCH_SIZE,
) {
  const tenantId = scopeTenantId(scope);
  return db
    .select({
      id: fileDeletions.id,
      objectKey: fileDeletions.objectKey,
      uploadId: fileDeletions.uploadId,
    })
    .from(fileDeletions)
    .where(
      and(
        tenantId === null ? undefined : eq(fileDeletions.tenantId, tenantId),
        eq(fileDeletions.location, location),
        lte(fileDeletions.deleteAfter, new Date(now)),
      ),
    )
    .orderBy(asc(fileDeletions.deleteAfter), asc(fileDeletions.id))
    .limit(limit);
}

// The workspaces with deletions due in their own buckets, longest due first.
export async function listByoDeletionTenants(
  scope: PlatformScope,
  db: Db,
  now: number,
  limit: number,
) {
  assertPlatform(scope);
  const rows = await db
    .select({ tenantId: fileDeletions.tenantId })
    .from(fileDeletions)
    .where(and(eq(fileDeletions.location, "byo"), lte(fileDeletions.deleteAfter, new Date(now))))
    .groupBy(fileDeletions.tenantId)
    .orderBy(asc(min(fileDeletions.deleteAfter)))
    .limit(limit);
  return rows.map((row) => row.tenantId);
}

// After their objects are gone: gives trial bytes back and drops the records in one D1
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
        trialBytesUsed: sql`max(0, ${tenants.trialBytesUsed} - coalesce((select sum(${fileDeletions.size}) from ${fileDeletions} where ${fileDeletions.tenantId} = ${tenants.id} and ${fileDeletions.location} = 'trial' and ${done}), 0))`,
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

const HOUR_MS = 60 * 60 * 1000;
const MAX_WAIT_HOURS = 7 * 24;

// The creator's bucket refused the deletions `ids` (25 at most), or without `ids` could not be used
// at all, so everything due in it waits: twice as long after each failure and at most a week. After
// `maxAttempts` failures a deletion is given up (SPEC §6.3).
// Returns how many records were given up.
export async function postponeByoDeletions(
  scope: TenantScope,
  db: Db,
  now: number,
  maxAttempts: number,
  ids?: string[],
) {
  const due = and(
    eq(fileDeletions.tenantId, tenantIdOf(scope)),
    eq(fileDeletions.location, "byo"),
    lte(fileDeletions.deleteAfter, new Date(now)),
    ids && inArray(fileDeletions.id, ids),
  );
  const [givenUp] = await db.batch([
    db.delete(fileDeletions).where(and(due, sql`${fileDeletions.attempts} + 1 >= ${maxAttempts}`)),
    db
      .update(fileDeletions)
      .set({
        attempts: sql`${fileDeletions.attempts} + 1`,
        deleteAfter: sql`${now} + ${HOUR_MS} * min(${MAX_WAIT_HOURS}, 1 << ${fileDeletions.attempts})`,
      })
      .where(due),
  ]);
  return givenUp.meta.changes;
}

// Trial files still to move to the creator's bucket (SPEC §6.4): `ready` ones, by id, after
// `after` when given. Uploads in progress move once confirmed, on a later run. One whose object
// was found missing is not tried again.
const toMove = and(eq(files.location, "trial"), eq(files.status, "ready"), isNull(files.missingAt));

export const listTrialFilesToMove = (scope: TenantScope, db: Db, limit: number, after?: string) =>
  fileRows.selectFields(
    scope,
    db,
    { id: files.id, objectKey: files.objectKey, name: files.name, mime: files.mime },
    {
      where: and(toMove, after ? gt(files.id, after) : undefined),
      orderBy: [asc(files.id)],
      limit,
    },
  );

// For the storage page: the creator's own files still in trial storage (uploads in progress too,
// not "Download all" zips), with their bytes, and how many of them cannot be moved.
export async function countTrialFilesToMove(scope: TenantScope, db: Db) {
  const left = sql`${files.missingAt} is null`;
  const [row] = await fileRows.selectFields(
    scope,
    db,
    {
      files: sql<number>`coalesce(sum(case when ${left} then 1 else 0 end), 0)`.mapWith(Number),
      bytes: sql<number>`coalesce(sum(case when ${left} then ${files.size} else 0 end), 0)`.mapWith(
        Number,
      ),
      missing: sql<number>`coalesce(sum(case when ${left} then 0 else 1 end), 0)`.mapWith(Number),
    },
    {
      where: and(
        eq(files.location, "trial"),
        inArray(files.status, ["ready", "uploading"]),
        sql`${files.kind} <> 'bundle'`,
      ),
    },
  );
  return { files: row?.files ?? 0, bytes: row?.bytes ?? 0, missing: row?.missing ?? 0 };
}

// Its trial object is gone, so it cannot move; only while it is still that trial file.
export async function markTrialFileMissing(
  scope: TenantScope,
  db: Db,
  file: { id: string; objectKey: string },
  now: number,
) {
  await fileRows.update(
    scope,
    db,
    { missingAt: new Date(now) },
    and(eq(files.id, file.id), eq(files.objectKey, file.objectKey), toMove),
  );
}

// After its object was copied to `key` in the creator's bucket: the file points there, and our
// copy becomes a pending deletion due at `deleteAfter`, whose bytes are released once it is
// deleted (finishDeletions). One D1 transaction, and only while the file is still the trial file
// that was copied and the connection still names that bucket, so of racing runs one switches it,
// and a removed file or a swapped bucket is left alone. False when nothing changed.
export async function switchToByo(
  scope: TenantScope,
  db: Db,
  file: { id: string; objectKey: string },
  key: string,
  conn: { cfAccountId: string; bucket: string },
  deleteAfter: number,
) {
  const tenantId = tenantIdOf(scope);
  const moving = and(
    eq(files.tenantId, tenantId),
    eq(files.id, file.id),
    eq(files.objectKey, file.objectKey),
    toMove,
    exists(
      db
        .select({ one: sql`1` })
        .from(storageConns)
        .where(
          and(
            eq(storageConns.tenantId, tenantId),
            eq(storageConns.cfAccountId, conn.cfAccountId),
            eq(storageConns.bucket, conn.bucket),
          ),
        ),
    ),
  );
  const set = fileUpdateSchema.parse({ location: "byo", objectKey: key, uploadId: null });
  const [, moved] = await db.batch([
    // A new id: `file_deletions.id` is the file's own once the file itself is removed.
    db.insert(fileDeletions).select(
      db
        .select({
          id: sql<string>`${uuidv7()}`.as("id"),
          tenantId: files.tenantId,
          location: files.location,
          objectKey: files.objectKey,
          uploadId: sql<null>`null`.as("upload_id"),
          size: files.size,
          deleteAfter: sql<Date>`${deleteAfter}`.as("delete_after"),
          attempts: sql<number>`0`.as("attempts"),
        })
        .from(files)
        .where(moving),
    ),
    db.update(files).set(set).where(moving).returning({ id: files.id }),
  ]);
  return moved.length > 0;
}

// Workspaces storing in their own, working bucket that still have trial files to move, for the
// sweep at 03:00 UTC (SPEC §6.4), the longest waiting first.
export async function listTenantsToMigrate(scope: PlatformScope, db: Db, limit: number) {
  assertPlatform(scope);
  const rows = await db
    .select({ tenantId: files.tenantId })
    .from(files)
    .innerJoin(tenants, eq(tenants.id, files.tenantId))
    .innerJoin(storageConns, eq(storageConns.tenantId, files.tenantId))
    .where(and(toMove, eq(tenants.storageMode, "byo"), eq(storageConns.status, "ok")))
    .groupBy(files.tenantId)
    .orderBy(asc(min(files.id)))
    .limit(limit);
  return rows.map((row) => row.tenantId);
}
