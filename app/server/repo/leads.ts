import { and, count, desc, eq, gte, isNull, lt, sql } from "drizzle-orm";

import type { Db } from "../db/client";
import { leadInsertSchema, leads, leadUpdateSchema, resources } from "../db/schema";
import type { TenantScope } from "./scope";
import { scopedTable } from "./scoped";

const leadRows = scopedTable(leads, {
  scopeKey: "tenantId",
  insertSchema: leadInsertSchema,
  updateSchema: leadUpdateSchema,
});

const isDuplicate = (error: unknown) => {
  for (let e = error; e instanceof Error; e = e.cause) {
    if (/UNIQUE constraint failed: leads\./.test(e.message)) return true;
  }
  return false;
};

// Stores an email given at the resource's email gate. One already stored there is left as it is
// and gives false, for our own count only: the visitor must not learn who submitted before. The
// caller has checked that the resource belongs to the scope. Throws if the resource was deleted
// meanwhile (the foreign key refuses the row), so no unlock is granted for a lead that was not kept.
export async function saveLead(scope: TenantScope, db: Db, resourceId: string, email: string) {
  try {
    await leadRows.insert(scope, db, { resourceId, email });
    return true;
  } catch (error) {
    if (isDuplicate(error)) return false;
    // Drizzle's error quotes the query's values, so it must not reach a log.
    // oxlint-disable-next-line eslint/preserve-caught-error -- the cause holds the email
    throw new Error("Saving a lead failed");
  }
}

// The `resource` filter value for leads whose resource was deleted; never a resource's id (a uuid).
export const DELETED_RESOURCES = "deleted";

export type LeadFilter = {
  // A resource's id or DELETED_RESOURCES; every lead when absent.
  resource?: string;
  // Only leads older than this lead id.
  before?: string;
  limit: number;
};

// The workspace's leads, newest first (ids are UUIDv7, so id order is time order). The title is the
// resource's current one, or the one saved when it was deleted.
export function listLeads(scope: TenantScope, db: Db, { resource, before, limit }: LeadFilter) {
  const currentTitle = db
    .select({ title: resources.title })
    .from(resources)
    .where(and(eq(resources.id, leads.resourceId), eq(resources.tenantId, leads.tenantId)));
  return leadRows.selectFields(
    scope,
    db,
    {
      id: leads.id,
      email: leads.email,
      createdAt: leads.createdAt,
      resourceId: leads.resourceId,
      title: sql<string>`coalesce(${leads.resourceTitle}, (${currentTitle}), '')`,
    },
    {
      where: and(
        resource === undefined
          ? undefined
          : resource === DELETED_RESOURCES
            ? isNull(leads.resourceId)
            : eq(leads.resourceId, resource),
        before === undefined ? undefined : lt(leads.id, before),
      ),
      orderBy: [desc(leads.id)],
      limit,
    },
  );
}

// How many leads the workspace got since `since`, those of deleted resources included.
export async function countLeads(scope: TenantScope, db: Db, since: Date) {
  const [row] = await leadRows.selectFields(
    scope,
    db,
    { total: count() },
    { where: gte(leads.createdAt, since) },
  );
  return row.total;
}
