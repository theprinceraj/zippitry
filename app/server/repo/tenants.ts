import { waitUntil } from "cloudflare:workers";
import { and, eq, exists, getTableColumns, gt, isNull, ne, notExists, or, sql } from "drizzle-orm";

import type { Db } from "../db/client";
import { uuidv7 } from "../db/ids";
import { handleHolds, tenantInsertSchema, tenants, tenantUpdateSchema } from "../db/schema";
import { logError } from "../log";
import {
  type HandleScope,
  handleScope,
  scopeTenantId,
  type TenantScope,
  tenantScope,
} from "./scope";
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

// The handle is taken or held for another workspace, or the owner has a workspace.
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

// How long a handle stays reserved for the workspace that renamed away from it (SPEC §8).
export const HANDLE_HOLD_MS = 30 * 24 * 60 * 60 * 1000;
// Holds one workspace can have at once, so renaming cannot be used to reserve handles in bulk.
export const HANDLE_HOLDS_MAX = 5;

// The workspace already holds HANDLE_HOLDS_MAX old handles, so it cannot leave another one yet.
export class HandleHoldLimitError extends Error {
  constructor() {
    super("Too many handle changes");
  }
}

// `handle`, still held at `now` for a workspace other than `tenantId`.
const heldForOther = (db: Db, handle: string, tenantId: string, now: number) =>
  db
    .select({ handle: handleHolds.handle })
    .from(handleHolds)
    .where(
      and(
        eq(handleHolds.handle, handle),
        ne(handleHolds.tenantId, tenantId),
        gt(handleHolds.expiresAt, new Date(now)),
      ),
    );

// Creates a workspace; the new row's id becomes its scope. Throws TenantConflictError when the
// handle or the owner is already taken: the UNIQUE indexes decide, so racing requests are safe.
// A handle held for another workspace counts as taken; the check is in the insert's transaction.
export async function createTenant(
  ctx: Ctx,
  values: Omit<typeof tenants.$inferInsert, "id">,
): Promise<typeof tenants.$inferSelect> {
  const id = uuidv7();
  const parsed = tenantInsertSchema.parse({ ...values, id });
  const { db } = ctx;
  const [[row], refused] = await db
    .batch([
      db
        .insert(tenants)
        .values({ ...parsed, id })
        .returning(),
      // Takes the insert back when the handle is held: SQLite has no conditional INSERT ... VALUES.
      db
        .delete(tenants)
        .where(and(eq(tenants.id, id), exists(heldForOther(db, parsed.handle, id, Date.now()))))
        .returning({ id: tenants.id }),
      // What is left is an expired hold; the handle has a new owner.
      db
        .delete(handleHolds)
        .where(and(eq(handleHolds.handle, parsed.handle), exists(ownRow(db, id, parsed.handle)))),
    ])
    .catch((error: unknown) => {
      throw uniqueConflict(error) ?? error;
    });
  if (refused.length > 0) throw new TenantConflictError("handle");
  // Drop a cached "unknown handle" so the new site is reachable at once.
  await forgetHandles(ctx, row.handle);
  return row;
}

// The workspace's row, only while it has `handle`.
const ownRow = (db: Db, tenantId: string, handle: string) =>
  db
    .select({ id: tenants.id })
    .from(tenants)
    .where(and(eq(tenants.id, tenantId), eq(tenants.handle, handle)));

// An update that names a handle, in one transaction, so racing requests of the workspace itself or of
// others cannot slip in between: the old handle is held for the workspace, the new one is taken unless
// it is held for another, and the workspace's own hold on it ends. An unchanged handle holds nothing.
async function renameTenant(
  scope: TenantScope,
  db: Db,
  set: Parameters<typeof tenantRows.update>[2] & { handle: string },
) {
  const tenantId = scopeTenantId(scope);
  if (tenantId === null) throw new TypeError("a rename needs a tenant scope");
  const now = Date.now();
  const expiresAt = new Date(now + HANDLE_HOLD_MS);
  const { handle } = set;
  const isTenant = eq(tenants.id, tenantId);
  // Leaves out the handle it takes back, and the one it leaves: the insert below holds that one
  // before the update reads this again.
  const holds = sql`(select count(*) from ${handleHolds} where ${handleHolds.tenantId} = ${tenants.id} and ${handleHolds.expiresAt} > ${now} and ${handleHolds.handle} not in (${handle}, ${tenants.handle}))`;
  const allowed = and(
    isTenant,
    notExists(heldForOther(db, handle, tenantId, now)),
    or(eq(tenants.handle, handle), sql`${holds} < ${HANDLE_HOLDS_MAX}`),
  );

  const [[before], held, , [row]] = await db.batch([
    db.select({ handle: tenants.handle }).from(tenants).where(isTenant),
    heldForOther(db, handle, tenantId, now),
    db
      .insert(handleHolds)
      .select(
        db
          .select({
            handle: tenants.handle,
            tenantId: tenants.id,
            expiresAt: sql<Date>`${expiresAt.getTime()}`.as("expires_at"),
          })
          .from(tenants)
          .where(and(allowed, ne(tenants.handle, handle))),
      )
      // An old, expired hold of the handle, whoever had it.
      .onConflictDoUpdate({ target: handleHolds.handle, set: { tenantId, expiresAt } }),
    db.update(tenants).set(set).where(allowed).returning(),
    db
      .delete(handleHolds)
      .where(and(eq(handleHolds.handle, handle), exists(ownRow(db, tenantId, handle)))),
  ]);
  if (held.length > 0) throw new TenantConflictError("handle");
  if (before && !row) throw new HandleHoldLimitError();
  return { row, before };
}

// Accepts every column, including status and ownerUserId: dashboard routes must .pick
// what a creator may change before calling this, never pass a request body through.
export async function updateTenant(
  scope: TenantScope,
  ctx: Ctx,
  set: Parameters<typeof tenantRows.update>[2],
) {
  const parsed = tenantUpdateSchema.parse(set);
  delete parsed.id;
  const { handle } = parsed;
  if (handle !== undefined) {
    // A handle another tenant has or holds throws TenantConflictError("handle"), as in createTenant.
    const { row, before } = await renameTenant(scope, ctx.db, { ...parsed, handle }).catch(
      (error: unknown) => {
        throw uniqueConflict(error) ?? error;
      },
    );
    // Handle or status changes must show on the public site now, not after the TTL.
    if (row) await forgetHandles(ctx, before.handle, row.handle);
    return row;
  }
  const [row] = await tenantRows.update(scope, ctx.db, set);
  if (row && "status" in set) await forgetHandles(ctx, row.handle);
  return row;
}
