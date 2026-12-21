import { waitUntil } from "cloudflare:workers";
import { eq, getTableColumns, isNull } from "drizzle-orm";

import type { Db } from "../db/client";
import { uuidv7 } from "../db/ids";
import { tenantInsertSchema, tenants, tenantUpdateSchema } from "../db/schema";
import { logError } from "../log";
import { type HandleScope, handleScope, type TenantScope, tenantScope } from "./scope";
import { scopedTable, type Statement } from "./scoped";

// A tenant's own row is scoped by its id, so a creator can only write their own profile.
const tenantRows = scopedTable(tenants, {
  scopeKey: "id",
  insertSchema: tenantInsertSchema,
  updateSchema: tenantUpdateSchema,
});

type Ctx = { db: Db; kv: KVNamespace };
type TenantRef = Pick<typeof tenants.$inferSelect, "id" | "status">;

// 60 s is KV's minimum TTL (SPEC §4). Unknown handles are cached too, as `{ ref: null }`.
const CACHE_TTL_SECONDS = 60;
const cacheKey = (handle: string) => `tenant-by-handle:${handle.toLowerCase()}`;

// The cache is an optimisation: a KV failure (e.g. 429 on hot keys) is logged, never surfaced,
// so a D1 answer or a committed write is not turned into an error.
async function bestEffort(action: string, op: Promise<unknown>) {
  try {
    await op;
  } catch (error) {
    logError(`tenant cache: ${action} failed`, error);
  }
}

// For every change of a handle or a status, once it is committed.
export const forgetHandles = (ctx: Ctx, ...handles: string[]) =>
  bestEffort("delete", Promise.all(handles.map((h) => ctx.kv.delete(cacheKey(h)))));

// What a creator page reads along with its tenant: a statement for the scope it is given.
export type PageQuery<Row> = (scope: TenantScope | HandleScope, db: Db) => Statement<Row>;

type CreatorSite<Row> = TenantRef & {
  // Missing only when the cache already says the workspace is not active.
  tenant?: typeof tenants.$inferSelect;
  // Empty unless the workspace is active.
  rows: Row[];
};

// Public creator sites: handle -> tenant, with the rows of `page`, in one D1 round trip (SPEC §4).
// Null for an unknown handle; `status` decides suspended/deleted pages. The cached id, or on a
// miss the handle itself, scopes one batch, so the tenant and the rows are from the same moment.
// A lookup racing a write can re-cache the old answer; it then lasts at most the TTL.
export async function findTenantByHandle<Row = never>(
  ctx: Ctx,
  handle: string,
  page?: PageQuery<Row>,
): Promise<CreatorSite<Row> | null> {
  const key = cacheKey(handle);
  // A failed or corrupt read counts as a miss.
  const cached = await ctx.kv
    .get<{ ref: TenantRef | null }>(key, "json")
    .catch((error: unknown) => {
      logError("tenant cache: get failed", error);
      return null;
    });
  if (cached && !cached.ref) return null;
  if (cached?.ref && cached.ref.status !== "active") return { ...cached.ref, rows: [] };

  const scope = cached?.ref ? tenantScope(cached.ref.id) : handleScope(handle);
  const tenantRow = tenantRows.statement(scope, ctx.db, getTableColumns(tenants));
  const [[tenant], rows] = page
    ? await ctx.db.batch([tenantRow, page(scope, ctx.db)])
    : [(await ctx.db.batch([tenantRow]))[0], []];
  if (!cached) {
    const ref = tenant ? { id: tenant.id, status: tenant.status } : null;
    // After the answer: the visitor does not wait for the write.
    waitUntil(
      bestEffort(
        "put",
        ctx.kv.put(key, JSON.stringify({ ref }), { expirationTtl: CACHE_TTL_SECONDS }),
      ),
    );
  }
  // A stale cache entry can still point at a tenant that renamed away.
  if (!tenant || tenant.handle !== handle.toLowerCase()) return null;
  const { id, status } = tenant;
  return { id, status, tenant, rows: status === "active" ? rows : [] };
}

// The id of the workspace `userId` owns, or null. Not scoped: like the handle lookup, this is
// what produces a scope (onboarding uses it to tell its own double submit from a taken handle).
export async function findTenantIdByOwner(db: Db, userId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: tenants.id })
    .from(tenants)
    .where(eq(tenants.ownerUserId, userId));
  return row?.id ?? null;
}

// True only for the workspace's first unlock ever (first_unlock_received, SPEC §8a): one row is
// stamped once, so two unlocks at once still send it once.
export async function markFirstUnlock(scope: TenantScope, db: Db): Promise<boolean> {
  const rows = await tenantRows.update(
    scope,
    db,
    { firstUnlockAt: new Date() },
    isNull(tenants.firstUnlockAt),
  );
  return rows.length > 0;
}

export const getTenant = (scope: TenantScope, ctx: Ctx) =>
  tenantRows.select(scope, ctx.db).then(([row]) => row);

// A create or update lost a UNIQUE race: the handle is taken, or the owner has a workspace.
export class TenantConflictError extends Error {
  constructor(readonly column: "handle" | "owner") {
    super(column === "handle" ? "Handle is taken" : "User already owns a workspace");
  }
}

// D1 reports "UNIQUE constraint failed: tenants.<column>"; Drizzle wraps it in `cause`.
function uniqueConflict(error: unknown): TenantConflictError | null {
  for (let e = error; e instanceof Error; e = e.cause) {
    const column = /UNIQUE constraint failed: tenants\.(handle|owner_user_id)/.exec(e.message)?.[1];
    if (column) return new TenantConflictError(column === "handle" ? "handle" : "owner");
  }
  return null;
}

// Creates a workspace; the new row's id becomes its scope. Throws TenantConflictError when the
// handle or the owner is already taken: the UNIQUE indexes decide, so racing requests are safe.
export async function createTenant(
  ctx: Ctx,
  values: Omit<typeof tenants.$inferInsert, "id">,
): Promise<typeof tenants.$inferSelect> {
  const [row] = await tenantRows
    .insert(tenantScope(uuidv7()), ctx.db, values)
    .catch((error: unknown) => {
      throw uniqueConflict(error) ?? error;
    });
  // Drop a cached "unknown handle" so the new site is reachable at once.
  await forgetHandles(ctx, row.handle);
  return row;
}

// Accepts every column, including status and ownerUserId: dashboard routes must .pick
// what a creator may change before calling this, never pass a request body through.
export async function updateTenant(
  scope: TenantScope,
  ctx: Ctx,
  set: Parameters<typeof tenantRows.update>[2],
) {
  // Only a handle or status change affects the cache, so only then read the old handle.
  const affectsCache = "handle" in set || "status" in set;
  const before = affectsCache ? await getTenant(scope, ctx) : undefined;
  // A handle another tenant holds throws TenantConflictError("handle"), as in createTenant.
  const [row] = await tenantRows.update(scope, ctx.db, set).catch((error: unknown) => {
    throw uniqueConflict(error) ?? error;
  });
  // Handle or status changes must show on the public site now, not after the TTL.
  if (before && row) await forgetHandles(ctx, before.handle, row.handle);
  return row;
}
