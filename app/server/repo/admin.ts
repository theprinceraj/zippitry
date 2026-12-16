// What admins read and change across workspaces (SPEC §8 `/admin`). Every function takes
// PLATFORM_SCOPE; the caller has checked the admin role (requireAdmin).
//
// A change and its `admin_audit` row are one batch, which D1 runs as one transaction. Every statement
// has the condition under which the change applies, and the change itself comes last, so either all
// of them apply or none: a double submit, or a second admin, changes nothing and writes no row.
import { and, count, desc, eq, exists, inArray, lt, ne, sql } from "drizzle-orm";

import type { Db } from "../db/client";
import { uuidv7 } from "../db/ids";
import {
  adminAudit,
  type AuditAction,
  type AuditTarget,
  reports,
  type ReportStatus,
  resources,
  SUSPENDABLE_RESOURCE_STATUSES,
  tenants,
  users,
} from "../db/schema";
import { type PlatformScope, scopeTenantId } from "./scope";
import { forgetHandles } from "./tenants";

type Ctx = { db: Db; kv: KVNamespace };
// Newest first by id (UUIDv7); `before` is the last id of the page before.
type Page = { before?: string; limit: number };
type By = { adminUserId: string; note: string | null };

// The type already says it; this also refuses a cast, as scopedTable does.
function assertPlatform(scope: PlatformScope) {
  if (scopeTenantId(scope) !== null) throw new TypeError("admin access needs PLATFORM_SCOPE");
}

export function listReports(
  scope: PlatformScope,
  db: Db,
  { status, before, limit }: Page & { status: ReportStatus },
) {
  assertPlatform(scope);
  return db
    .select({
      id: reports.id,
      reason: reports.reason,
      details: reports.details,
      status: reports.status,
      createdAt: reports.createdAt,
      tenantId: reports.tenantId,
      handle: tenants.handle,
      tenantStatus: tenants.status,
      // Null for a whole page, and for a resource deleted since, whose saved title is `deletedTitle`.
      resourceId: reports.resourceId,
      deletedTitle: reports.resourceTitle,
      title: resources.title,
      slug: resources.slug,
      resourceStatus: resources.status,
    })
    .from(reports)
    .innerJoin(tenants, eq(tenants.id, reports.tenantId))
    .leftJoin(resources, eq(resources.id, reports.resourceId))
    .where(and(eq(reports.status, status), before ? lt(reports.id, before) : undefined))
    .orderBy(desc(reports.id))
    .limit(limit);
}

export function listSuspendedTenants(scope: PlatformScope, db: Db, { before, limit }: Page) {
  assertPlatform(scope);
  return db
    .select({ id: tenants.id, handle: tenants.handle })
    .from(tenants)
    .where(and(eq(tenants.status, "suspended"), before ? lt(tenants.id, before) : undefined))
    .orderBy(desc(tenants.id))
    .limit(limit);
}

export function listSuspendedResources(scope: PlatformScope, db: Db, { before, limit }: Page) {
  assertPlatform(scope);
  return db
    .select({
      id: resources.id,
      handle: tenants.handle,
      title: resources.title,
      suspendedFrom: resources.suspendedFrom,
    })
    .from(resources)
    .innerJoin(tenants, eq(tenants.id, resources.tenantId))
    .where(and(eq(resources.status, "suspended"), before ? lt(resources.id, before) : undefined))
    .orderBy(desc(resources.id))
    .limit(limit);
}

// The latest actions. `handle` is null only if the target is gone (a resource deleted since).
export function listAudit(scope: PlatformScope, db: Db, limit: number) {
  assertPlatform(scope);
  return (
    db
      .select({
        id: adminAudit.id,
        admin: sql<string>`coalesce(${users.name}, ${users.email}, ${users.id})`,
        action: adminAudit.action,
        targetType: adminAudit.targetType,
        targetId: adminAudit.targetId,
        note: adminAudit.note,
        createdAt: adminAudit.createdAt,
        handle: tenants.handle,
        title: resources.title,
      })
      .from(adminAudit)
      .innerJoin(users, eq(users.id, adminAudit.adminUserId))
      .leftJoin(
        resources,
        and(eq(adminAudit.targetType, "resource"), eq(resources.id, adminAudit.targetId)),
      )
      .leftJoin(
        reports,
        and(eq(adminAudit.targetType, "report"), eq(reports.id, adminAudit.targetId)),
      )
      // Ids are unique across tables, so a tenant's own id matches only its own row.
      .leftJoin(
        tenants,
        eq(
          tenants.id,
          sql`coalesce(${resources.tenantId}, ${reports.tenantId}, ${adminAudit.targetId})`,
        ),
      )
      .orderBy(desc(adminAudit.id))
      .limit(limit)
  );
}

export async function platformCounts(scope: PlatformScope, db: Db) {
  assertPlatform(scope);
  const [[workspaces], [allResources]] = await db.batch([
    db.select({ n: count() }).from(tenants).where(ne(tenants.status, "deleted")),
    db.select({ n: count() }).from(resources),
  ]);
  return { workspaces: workspaces.n, resources: allResources.n };
}

// An `admin_audit` row as a SELECT list, in the table's column order: INSERT ... SELECT writes it
// only if the SELECT finds the row to change.
const auditRow = (by: By, action: AuditAction, targetType: AuditTarget, targetId: string) => ({
  id: sql<string>`${uuidv7()}`.as("id"),
  adminUserId: sql<string>`${by.adminUserId}`.as("admin_user_id"),
  action: sql<AuditAction>`${action}`.as("action"),
  targetType: sql<AuditTarget>`${targetType}`.as("target_type"),
  targetId: sql<string>`${targetId}`.as("target_id"),
  note: sql<string | null>`${by.note}`.as("note"),
  createdAt: sql<Date>`${Date.now()}`.as("created_at"),
});

// Suspends or restores a workspace; false when it was not in the state this changes. Suspending it
// from a report (`reportId`, ignored unless it is about this workspace) marks that report
// actioned, also one dismissed before.
export async function setTenantSuspended(
  scope: PlatformScope,
  ctx: Ctx,
  {
    tenantId,
    suspend,
    reportId,
    ...by
  }: By & {
    tenantId: string;
    suspend: boolean;
    reportId?: string;
  },
): Promise<boolean> {
  assertPlatform(scope);
  const { db } = ctx;
  const target = and(
    eq(tenants.id, tenantId),
    eq(tenants.status, suspend ? "active" : "suspended"),
  );
  const [, , rows] = await db.batch([
    db.insert(adminAudit).select(
      db
        .select(auditRow(by, suspend ? "suspend" : "restore", "tenant", tenantId))
        .from(tenants)
        .where(target),
    ),
    db
      .update(reports)
      .set({ status: "actioned" })
      .where(
        and(
          eq(reports.id, suspend && reportId ? reportId : ""),
          eq(reports.tenantId, tenantId),
          ne(reports.status, "actioned"),
          exists(db.select({ id: tenants.id }).from(tenants).where(target)),
        ),
      ),
    db
      .update(tenants)
      .set({ status: suspend ? "suspended" : "active" })
      .where(target)
      .returning({ handle: tenants.handle }),
  ]);
  if (rows.length === 0) return false;
  await forgetHandles(ctx, rows[0].handle);
  return true;
}

// The same for a resource. A restore gives back the status it was suspended from, so a draft is
// never published by it (one suspended by hand, without that, comes back as a draft).
export async function setResourceSuspended(
  scope: PlatformScope,
  db: Db,
  {
    resourceId,
    suspend,
    reportId,
    ...by
  }: By & {
    resourceId: string;
    suspend: boolean;
    reportId?: string;
  },
): Promise<boolean> {
  assertPlatform(scope);
  const target = and(
    eq(resources.id, resourceId),
    suspend
      ? inArray(resources.status, SUSPENDABLE_RESOURCE_STATUSES)
      : eq(resources.status, "suspended"),
  );
  const [, , rows] = await db.batch([
    db.insert(adminAudit).select(
      db
        .select(auditRow(by, suspend ? "suspend" : "restore", "resource", resourceId))
        .from(resources)
        .where(target),
    ),
    db
      .update(reports)
      .set({ status: "actioned" })
      .where(
        and(
          eq(reports.id, suspend && reportId ? reportId : ""),
          eq(reports.resourceId, resourceId),
          ne(reports.status, "actioned"),
          exists(db.select({ id: resources.id }).from(resources).where(target)),
        ),
      ),
    db
      .update(resources)
      // SQLite reads the old row on the right-hand side, whatever the order.
      .set(
        suspend
          ? { status: "suspended", suspendedFrom: sql`${resources.status}` }
          : { status: sql`coalesce(${resources.suspendedFrom}, 'draft')`, suspendedFrom: null },
      )
      .where(target)
      .returning({ id: resources.id }),
  ]);
  return rows.length > 0;
}

// Closes an open report without changing what it is about; false when it was not open.
export async function closeReport(
  scope: PlatformScope,
  db: Db,
  { reportId, status, ...by }: By & { reportId: string; status: "actioned" | "dismissed" },
): Promise<boolean> {
  assertPlatform(scope);
  const target = and(eq(reports.id, reportId), eq(reports.status, "open"));
  const [, rows] = await db.batch([
    db.insert(adminAudit).select(
      db
        .select(
          auditRow(by, status === "dismissed" ? "dismiss" : "mark_actioned", "report", reportId),
        )
        .from(reports)
        .where(target),
    ),
    db.update(reports).set({ status }).where(target).returning({ id: reports.id }),
  ]);
  return rows.length > 0;
}
