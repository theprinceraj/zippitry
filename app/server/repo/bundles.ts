// A resource's "Download all" zip (SPEC §6.3): a `files` row of kind `bundle`, at most one per
// resource. repo/files.ts writes it and removes it whenever the resource's ready files change.
import { and, desc, eq, sql } from "drizzle-orm";

import type { Db } from "../db/client";
import { files, tenants } from "../db/schema";
import { DELETION_BATCH_SIZE, fileRows, queueDeletions, startedBefore } from "./files";
import type { TenantScope } from "./scope";

const bundleOf = (resourceId: string) =>
  and(eq(files.resourceId, resourceId), eq(files.kind, "bundle"));

// The resource's bundle in any status, or undefined.
export async function getBundle(scope: TenantScope, db: Db, resourceId: string) {
  const [row] = await fileRows.select(scope, db, { where: bundleOf(resourceId), limit: 1 });
  return row;
}

// Gives up on a bundle whose upload was never confirmed and started before `single`, or before
// `multipart` if it goes up in parts.
export const queueAbandonedBundle = (
  scope: TenantScope,
  db: Db,
  resourceId: string,
  single: Date,
  multipart: Date,
  graceMs: number,
) =>
  queueDeletions(
    scope,
    db,
    graceMs,
    and(bundleOf(resourceId), eq(files.status, "uploading"), startedBefore(single, multipart)),
  );

// Makes room for `bytes` of trial storage by removing bundles the workspace has there, largest
// first and no more than it takes. Only those past `graceMs`, whose space is free as soon as their
// objects are deleted. True when some were queued for deletion (or none has to be); a date when
// they would do only from then on; false, with nothing removed, when bundles are not what is in
// the way.
export async function dropBundlesFor(
  scope: TenantScope,
  db: Db,
  bytes: number,
  quota: number,
  graceMs: number,
  now = Date.now(),
): Promise<boolean | Date> {
  const [bundles, [tenant]] = await Promise.all([
    fileRows.select(scope, db, {
      where: and(eq(files.kind, "bundle"), eq(files.location, "trial")),
      orderBy: [desc(files.size)],
    }),
    db.select({ used: tenants.trialBytesUsed }).from(tenants).where(eq(tenants.id, scope.tenantId)),
  ]);
  const needed = (tenant?.used ?? 0) + bytes - quota;
  // Freed since the upload was refused: it fits now.
  if (needed <= 0) return true;
  const freeAt = (row: { createdAt: Date }) => row.createdAt.getTime() + graceMs;
  const drop: string[] = [];
  let freed = 0;
  const free = bundles.filter((row) => freeAt(row) <= now);
  for (const row of free.slice(0, DELETION_BATCH_SIZE)) {
    if (freed >= needed) break;
    freed += row.size;
    drop.push(row.id);
  }
  if (freed >= needed) {
    // Checked again as they go: their sizes and the quota may have moved since they were read.
    const ids = sql`select value from json_each(${JSON.stringify(drop)})`;
    const stillFits = sql`(select ${tenants.trialBytesUsed} from ${tenants} where ${tenants.id} = ${scope.tenantId}) + ${bytes} - (select coalesce(sum(${files.size}), 0) from ${files} where ${files.id} in (${ids}) and ${files.tenantId} = ${scope.tenantId}) <= ${quota}`;
    const filter = and(eq(files.kind, "bundle"), sql`${files.id} in (${ids})`, stillFits);
    return (await queueDeletions(scope, db, graceMs, filter)) > 0;
  }
  // The first moment when the zips free by then would be enough.
  const enough = bundles.map(freeAt).filter((at) => {
    const byThen = bundles.filter((row) => freeAt(row) <= at);
    return byThen.reduce((sum, row) => sum + row.size, 0) >= needed;
  });
  return enough.length > 0 && new Date(Math.min(...enough));
}
