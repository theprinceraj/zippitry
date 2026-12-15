// A resource's "Download all" zip (SPEC §6.3): a `files` row of kind `bundle`, at most one per
// resource. repo/files.ts writes it and removes it whenever the resource's ready files change.
import { and, eq, lt } from "drizzle-orm";

import type { Db } from "../db/client";
import { files } from "../db/schema";
import { fileRows, queueDeletions } from "./files";
import type { TenantScope } from "./scope";

const bundleOf = (resourceId: string) =>
  and(eq(files.resourceId, resourceId), eq(files.kind, "bundle"), eq(files.location, "trial"));

// The resource's bundle in any status, or undefined.
export async function getBundle(scope: TenantScope, db: Db, resourceId: string) {
  const [row] = await fileRows.select(scope, db, { where: bundleOf(resourceId), limit: 1 });
  return row;
}

// Gives up on a bundle whose upload started before `before` and was never confirmed.
export const queueAbandonedBundle = (
  scope: TenantScope,
  db: Db,
  resourceId: string,
  before: Date,
  graceMs: number,
) =>
  queueDeletions(
    scope,
    db,
    graceMs,
    and(bundleOf(resourceId), eq(files.status, "uploading"), lt(files.createdAt, before)),
  );
