import { and, asc, eq, sql } from "drizzle-orm";

import type { Db } from "../db/client";
import { fileInsertSchema, files, fileUpdateSchema, tenants } from "../db/schema";
import { scopeTenantId, type TenantScope } from "./scope";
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

// A resource's uploaded files, oldest first; uploads still in progress are left out.
export const listReadyFiles = (scope: TenantScope, db: Db, resourceId: string) =>
  fileRows.selectFields(
    scope,
    db,
    { id: files.id, name: files.name, size: files.size },
    {
      where: and(eq(files.resourceId, resourceId), eq(files.status, "ready")),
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

export const deleteResourceFiles = (scope: TenantScope, db: Db, resourceId: string) =>
  fileRows.delete(scope, db, eq(files.resourceId, resourceId));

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
