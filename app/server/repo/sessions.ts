// Sessions (SPEC §10). The browser holds a random token; D1 holds only its SHA-256 hash, so a
// leaked database row cannot be replayed as a cookie. Sessions are always hard-deleted.
import { eq, inArray, isNotNull, lte, or } from "drizzle-orm";

import type { Db } from "../db/client";
import { sessions, storageConns, tenants, users } from "../db/schema";
import { logError } from "../log";

const DAY_MS = 24 * 60 * 60 * 1000;
export const SESSION_TTL_MS = 30 * DAY_MS;
// Sliding expiry is refreshed at most once a day, so a busy session is not a D1 write per request.
const REFRESH_AFTER_MS = DAY_MS;
// However recently it was used, a session ends this long after it was created, so a stolen cookie
// stops working. Admins can suspend any workspace, so theirs ends sooner.
export const SESSION_MAX_AGE_MS = 90 * DAY_MS;
export const ADMIN_SESSION_MAX_AGE_MS = 7 * DAY_MS;

// 32 random bytes in base64url: 43 characters, no padding.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export async function hashSessionToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return base64url(new Uint8Array(digest));
}

export type SessionUser = typeof users.$inferSelect;
export type SessionTenant = typeof tenants.$inferSelect;

export async function createSession(db: Db, userId: string, now = Date.now()) {
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const expiresAt = new Date(now + SESSION_TTL_MS);
  const id = await hashSessionToken(token);
  await db.insert(sessions).values({ id, userId, expiresAt, createdAt: new Date(now) });
  return { token, expiresAt };
}

// The signed-in user, their workspace (null before onboarding) and its connection's status (null
// without one) for a token, or null.
// One query (SPEC §4): not scoped, because this lookup is what produces the dashboard's scope.
// Expired sessions, sessions past their maximum age and sessions of soft-deleted users are deleted
// on sight; a session whose expiry was last pushed back over a day ago gets a new 30-day expiry, or
// what is left of its maximum age (`refreshed`).
export async function findSession(db: Db, token: string, now = Date.now()) {
  if (!TOKEN_PATTERN.test(token)) return null;
  const id = await hashSessionToken(token);
  const [row] = await db
    .select({
      user: users,
      tenant: tenants,
      storageStatus: storageConns.status,
      expiresAt: sessions.expiresAt,
      createdAt: sessions.createdAt,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .leftJoin(tenants, eq(tenants.ownerUserId, users.id))
    .leftJoin(storageConns, eq(storageConns.tenantId, tenants.id))
    .where(eq(sessions.id, id));
  if (!row) return null;
  const maxAge = row.user.platformRole === "admin" ? ADMIN_SESSION_MAX_AGE_MS : SESSION_MAX_AGE_MS;
  const endsAt = row.createdAt.getTime() + maxAge;
  if (row.expiresAt.getTime() <= now || endsAt <= now || row.user.deletedAt !== null) {
    await db.delete(sessions).where(eq(sessions.id, id));
    return null;
  }
  const expiresAt = new Date(Math.min(now + SESSION_TTL_MS, endsAt));
  if (expiresAt.getTime() - row.expiresAt.getTime() < REFRESH_AFTER_MS) {
    return { ...row, refreshed: false };
  }
  await db.update(sessions).set({ expiresAt }).where(eq(sessions.id, id));
  return { ...row, expiresAt, refreshed: true };
}

// The hourly sweep (workers/app.ts): sessions that expired or belong to a soft-deleted user,
// including ones never presented again. Deleted in batches of ids, so no single statement runs
// long enough to hit D1's per-query time limit, and at most SWEEP_BATCHES of them a run, one D1
// query each and one more when all were full, within the sweep's share of the invocation's queries
// (app/server/uploads.ts); the rest waits for the next run, which is logged.
export const SWEEP_BATCH_SIZE = 1000;
export const SWEEP_BATCHES = 3;

export async function deleteStaleSessions(
  db: Db,
  now = Date.now(),
  batchSize = SWEEP_BATCH_SIZE,
  batches = SWEEP_BATCHES,
) {
  const deletedUsers = db.select({ id: users.id }).from(users).where(isNotNull(users.deletedAt));
  const isStale = or(
    lte(sessions.expiresAt, new Date(now)),
    inArray(sessions.userId, deletedUsers),
  );
  const stale = db.select({ id: sessions.id }).from(sessions).where(isStale).limit(batchSize);
  for (let i = 0; i < batches; i++) {
    const result = await db.delete(sessions).where(inArray(sessions.id, stale));
    if (result.meta.changes < batchSize) return;
  }
  // Every batch was full: one more query says whether any are left.
  const [left] = await db.select({ id: sessions.id }).from(sessions).where(isStale).limit(1);
  if (left) logError("sessions: sweep is behind", undefined, { batches });
}

export async function deleteSession(db: Db, token: string) {
  if (!TOKEN_PATTERN.test(token)) return;
  await db.delete(sessions).where(eq(sessions.id, await hashSessionToken(token)));
}

// "Sign out of all devices": every session of the user, the current one included.
export async function deleteUserSessions(db: Db, userId: string) {
  await db.delete(sessions).where(eq(sessions.userId, userId));
}
