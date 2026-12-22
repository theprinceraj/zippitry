import { createScheduledController } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

import worker from "../workers/app";

import { getDb } from "~/server/db/client";
import { sessions, users } from "~/server/db/schema";
import {
  ADMIN_SESSION_MAX_AGE_MS,
  createSession,
  deleteStaleSessions,
  findSession,
  hashSessionToken,
  SESSION_MAX_AGE_MS,
  SESSION_TTL_MS,
  SWEEP_BATCHES,
} from "~/server/repo/sessions";
import { createTenant } from "~/server/repo/tenants";
import { isCrossOriginMutation, startSession } from "~/server/session";

const db = getDb(env.DB);
const DAY_MS = 24 * 60 * 60 * 1000;
const APP = "http://app.localhost";

async function newUser(values: Partial<typeof users.$inferInsert> = {}) {
  const [user] = await db.insert(users).values(values).returning();
  return user;
}

const sessionRow = async (token: string) =>
  (
    await db
      .select()
      .from(sessions)
      .where(eq(sessions.id, await hashSessionToken(token)))
  )[0];

const tokenFrom = (setCookie: string) => /^__Host-session=([^;]*)/.exec(setCookie)?.[1] ?? "";

function fetchApp(path: string, init: RequestInit & { token?: string } = {}) {
  const { token, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (token) headers.set("Cookie", `__Host-session=${token}`);
  return exports.default.fetch(`${APP}${path}`, { redirect: "manual", ...rest, headers });
}

describe("sessions repo", () => {
  it("stores only the SHA-256 hash of a 32-byte token", async () => {
    const user = await newUser();
    const now = Date.now();
    const { token, expiresAt } = await createSession(db, user.id, now);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAt.getTime()).toBe(now + SESSION_TTL_MS);
    const row = await sessionRow(token);
    expect(row.userId).toBe(user.id);
    expect(row.id).not.toBe(token);
    expect(await db.select().from(sessions).where(eq(sessions.id, token))).toEqual([]);
  });

  it("finds the user for a valid token and nothing for an unknown or malformed one", async () => {
    const user = await newUser({ name: "Shara" });
    const { token } = await createSession(db, user.id);
    expect(await findSession(db, token)).toMatchObject({ user: { id: user.id }, refreshed: false });
    const other = "A".repeat(43);
    expect(await findSession(db, other)).toBeNull();
    expect(await findSession(db, "short")).toBeNull();
  });

  it("deletes an expired session instead of returning it", async () => {
    const user = await newUser();
    const created = Date.now() - SESSION_TTL_MS - 1;
    const { token } = await createSession(db, user.id, created);
    expect(await findSession(db, token)).toBeNull();
    expect(await sessionRow(token)).toBeUndefined();
  });

  it("slides the expiry at most once a day", async () => {
    const user = await newUser();
    const created = Date.now();
    const { token } = await createSession(db, user.id, created);

    // Within the first day: no write.
    const early = await findSession(db, token, created + DAY_MS - 1000);
    expect(early).toMatchObject({ refreshed: false });
    expect((await sessionRow(token)).expiresAt.getTime()).toBe(created + SESSION_TTL_MS);

    // After a day: pushed back to 30 days from now.
    const later = created + DAY_MS + 1000;
    const refreshed = await findSession(db, token, later);
    expect(refreshed).toMatchObject({ refreshed: true });
    expect((await sessionRow(token)).expiresAt.getTime()).toBe(later + SESSION_TTL_MS);
  });

  it("ends a session 90 days after creation, however recently it was used", async () => {
    const user = await newUser();
    const created = Date.now();
    const { token } = await createSession(db, user.id, created);
    const end = created + SESSION_MAX_AGE_MS;
    for (const day of [20, 40, 60]) {
      expect(await findSession(db, token, created + day * DAY_MS)).toMatchObject({
        refreshed: true,
      });
    }
    // The last refresh stopped at the cap, so using it again writes nothing.
    expect((await sessionRow(token)).expiresAt.getTime()).toBe(end);
    expect(await findSession(db, token, end - 1)).toMatchObject({ refreshed: false });
    expect(await findSession(db, token, end)).toBeNull();
    expect(await sessionRow(token)).toBeUndefined();
  });

  it("refuses a session past the cap even when its row expires later", async () => {
    const user = await newUser();
    const now = Date.now();
    const { token } = await createSession(db, user.id, now - SESSION_MAX_AGE_MS);
    await db
      .update(sessions)
      .set({ expiresAt: new Date(now + DAY_MS) })
      .where(eq(sessions.userId, user.id));
    expect(await findSession(db, token, now)).toBeNull();
    expect(await sessionRow(token)).toBeUndefined();
  });

  it("ends an admin's session after 7 days", async () => {
    const admin = await newUser({ platformRole: "admin" });
    const created = Date.now();
    const { token } = await createSession(db, admin.id, created);
    const end = created + ADMIN_SESSION_MAX_AGE_MS;
    expect(await findSession(db, token, end - 1)).toMatchObject({ user: { id: admin.id } });
    expect(await findSession(db, token, end)).toBeNull();
    expect(await sessionRow(token)).toBeUndefined();
  });

  it("deletes a presented session of a soft-deleted user", async () => {
    const user = await newUser({ deletedAt: new Date() });
    const { token } = await createSession(db, user.id);
    expect(await findSession(db, token)).toBeNull();
    expect(await sessionRow(token)).toBeUndefined();
  });
});

describe("startSession", () => {
  it("returns a __Host- cookie that is HttpOnly, Secure, SameSite=Lax and lasts 30 days", async () => {
    const user = await newUser();
    const setCookie = await startSession(db, user.id);
    expect(setCookie).toMatch(
      /^__Host-session=[A-Za-z0-9_-]{43}; Max-Age=2592000; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
    );
    expect((await sessionRow(tokenFrom(setCookie))).userId).toBe(user.id);
  });
});

describe("dashboard sessions", () => {
  it("redirects a signed-out visitor to /login", async () => {
    const res = await fetchApp("/");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/login");
  });

  it("shows the dashboard to a signed-in user with a workspace", async () => {
    const user = await newUser({ name: "Shara" });
    await createTenant(
      { db, kv: env.KV },
      { ownerUserId: user.id, handle: "shara-session", displayName: "Shara" },
    );
    const token = tokenFrom(await startSession(db, user.id));
    const res = await fetchApp("/", { token });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Signed in as Shara.");
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("refreshes the cookie when the sliding expiry moves", async () => {
    const user = await newUser();
    const { token } = await createSession(db, user.id, Date.now() - 2 * DAY_MS);
    const res = await fetchApp("/onboarding", { token });
    expect(res.status).toBe(200);
    expect(res.headers.get("Set-Cookie")).toContain(`__Host-session=${token}; Max-Age=2592000;`);
  });

  it("clears a cookie whose session is gone", async () => {
    const res = await fetchApp("/", { token: "A".repeat(43) });
    expect(res.status).toBe(302);
    expect(res.headers.get("Set-Cookie")).toMatch(/^__Host-session=; Max-Age=0;/);
  });

  it("serves /login on app.<root> only, and sends signed-in users home", async () => {
    const page = await fetchApp("/login");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Continue with Google");
    expect(html).toContain("Continue with X");

    const user = await newUser();
    const token = tokenFrom(await startSession(db, user.id));
    const signedIn = await fetchApp("/login", { token });
    expect(signedIn.status).toBe(302);
    expect(signedIn.headers.get("Location")).toBe("/");

    expect((await exports.default.fetch("http://localhost/login")).status).toBe(404);
  });

  it("signs out: deletes the row, clears the cookie, goes to /login", async () => {
    const user = await newUser();
    const token = tokenFrom(await startSession(db, user.id));
    const res = await fetchApp("/sign-out", {
      method: "POST",
      token,
      headers: { Origin: APP },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/login");
    expect(res.headers.get("Set-Cookie")).toMatch(/^__Host-session=; Max-Age=0;/);
    expect(await sessionRow(token)).toBeUndefined();
    expect((await fetchApp("/", { token })).headers.get("Location")).toBe("/login");
  });

  it("signs out of all devices from /settings, in a suspended workspace too", async () => {
    const other = await createSession(db, (await newUser()).id);
    for (const status of ["active", "suspended"] as const) {
      const user = await newUser();
      await createTenant(
        { db, kv: env.KV },
        { ownerUserId: user.id, handle: `all-out-${status}`, displayName: "S", status },
      );
      const here = await createSession(db, user.id);
      // Due for a refresh, which must not set the cookie again.
      const phone = await createSession(db, user.id, Date.now() - 2 * DAY_MS);
      expect(await (await fetchApp("/settings", { token: here.token })).text()).toContain(
        "Sign out of all devices",
      );
      const post = (origin: string) =>
        fetchApp("/sign-out?all", {
          method: "POST",
          token: phone.token,
          headers: { Origin: origin },
        });
      expect((await post("https://evil.example")).status).toBe(403);
      expect(await sessionRow(here.token)).toBeDefined();

      const res = await post(APP);
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe("/login");
      const cookies = res.headers.getSetCookie();
      expect(cookies).toHaveLength(1);
      expect(cookies[0]).toMatch(/^__Host-session=; Max-Age=0;/);
      expect(await db.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual([]);
    }
    expect(await sessionRow(other.token)).toBeDefined();
  });

  it("signs an admin without a workspace out of all devices, from /admin", async () => {
    const admin = await newUser({ platformRole: "admin" });
    const { token } = await createSession(db, admin.id);
    const other = await createSession(db, admin.id);
    expect(await (await fetchApp("/admin", { token })).text()).toContain("Sign out of all devices");
    await fetchApp("/sign-out?all", { method: "POST", token, headers: { Origin: APP } });
    expect(await sessionRow(token)).toBeUndefined();
    expect(await sessionRow(other.token)).toBeUndefined();
    // Signed out, it ends nothing and says so by leading back to the button.
    const res = await fetchApp("/sign-out?all", { method: "POST", headers: { Origin: APP } });
    expect(res.headers.get("Location")).toBe("/login?redirectTo=/settings");
    expect(res.headers.has("Set-Cookie")).toBe(false);
  });

  it("signs out a session due for a refresh with a single clearing Set-Cookie", async () => {
    const user = await newUser();
    const { token } = await createSession(db, user.id, Date.now() - 2 * DAY_MS);
    const res = await fetchApp("/sign-out", { method: "POST", token, headers: { Origin: APP } });
    expect(res.status).toBe(302);
    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(/^__Host-session=; Max-Age=0;/);
    expect(await sessionRow(token)).toBeUndefined();
  });

  it("logs a D1 failure while loading the session and serves the visitor as signed out", async () => {
    const user = await newUser();
    const token = tokenFrom(await startSession(db, user.id));
    const failure = new Error("D1 is down");
    const prepare = vi.spyOn(env.DB, "prepare").mockImplementation(() => {
      throw failure;
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await fetchApp("/", { token });
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe("/login");
      // The cookie is kept: the session may still be valid once D1 answers again.
      expect(res.headers.get("Set-Cookie")).toBeNull();
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "session lookup failed",
          requestId: res.headers.get("x-request-id"),
          error: expect.objectContaining({ message: "D1 is down" }) as unknown,
        }),
      );
    } finally {
      prepare.mockRestore();
      log.mockRestore();
    }
    expect(await sessionRow(token)).toBeDefined();
  });
});

describe("scheduled session sweep", () => {
  it("deletes expired sessions and those of soft-deleted users, keeping live ones", async () => {
    const now = Date.now();
    const live = await createSession(db, (await newUser()).id, now);
    const expired = await createSession(db, (await newUser()).id, now - SESSION_TTL_MS - 1);
    const deleted = await createSession(db, (await newUser({ deletedAt: new Date() })).id, now);
    await worker.scheduled(
      createScheduledController({ scheduledTime: now, cron: "0 * * * *" }),
      env,
    );
    expect(await sessionRow(live.token)).toBeDefined();
    expect(await sessionRow(expired.token)).toBeUndefined();
    expect(await sessionRow(deleted.token)).toBeUndefined();
  });

  it("deletes in batches until fewer than a batch remain", async () => {
    const now = Date.now();
    const user = await newUser();
    const expired = [];
    for (let i = 0; i < 5; i++)
      expired.push(await createSession(db, user.id, now - SESSION_TTL_MS - 1));
    const live = await createSession(db, user.id, now);
    const prepare = vi.spyOn(env.DB, "prepare");
    await deleteStaleSessions(db, now, 2);
    const deletes = prepare.mock.calls.filter(([sql]) => /^delete from "sessions"/i.test(sql));
    prepare.mockRestore();
    // 2 + 2 + 1: the last batch is short, which ends the loop.
    expect(deletes).toHaveLength(3);
    for (const s of expired) expect(await sessionRow(s.token)).toBeUndefined();
    expect(await sessionRow(live.token)).toBeDefined();
  });

  it("does at most its number of batches a run, and says when it is behind", async () => {
    const now = Date.now();
    const user = await newUser();
    for (let i = 0; i < 2 * SWEEP_BATCHES + 1; i++) {
      await createSession(db, user.id, now - SESSION_TTL_MS - 1);
    }
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const prepare = vi.spyOn(env.DB, "prepare");
    try {
      await deleteStaleSessions(db, now, 2);
      const deletes = prepare.mock.calls.filter(([sql]) => /^delete from "sessions"/i.test(sql));
      expect(deletes).toHaveLength(SWEEP_BATCHES);
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({ event: "sessions: sweep is behind", batches: SWEEP_BATCHES }),
      );
    } finally {
      prepare.mockRestore();
      log.mockRestore();
    }
    const left = await db.select().from(sessions).where(eq(sessions.userId, user.id));
    expect(left).toHaveLength(1);
  });

  it("does not say it is behind when it deleted exactly what was due", async () => {
    const now = Date.now();
    const user = await newUser();
    // Other tests' stale sessions are gone first.
    await deleteStaleSessions(db, now);
    for (let i = 0; i < 2 * SWEEP_BATCHES; i++) {
      await createSession(db, user.id, now - SESSION_TTL_MS - 1);
    }
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await deleteStaleSessions(db, now, 2);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
    expect(await db.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual([]);
  });

  it("logs and rethrows when the sweep fails", async () => {
    const failure = new Error("D1 down");
    const prepare = vi.spyOn(env.DB, "prepare").mockImplementation(() => {
      throw failure;
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        worker.scheduled(
          createScheduledController({ scheduledTime: Date.now(), cron: "0 * * * *" }),
          env,
        ),
      ).rejects.toThrow("session sweep failed");
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "session sweep failed",
          requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
          error: expect.objectContaining({ message: "D1 down" }) as unknown,
        }),
      );
    } finally {
      prepare.mockRestore();
      log.mockRestore();
    }
  });
});

const req = (method: string, origin?: string) =>
  new Request(`${APP}/sign-out`, { method, headers: origin ? { Origin: origin } : {} });

describe("Origin check on mutations", () => {
  it("rejects mutations from another origin", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(isCrossOriginMutation(req(method, "https://evil.example"))).toBe(true);
      expect(isCrossOriginMutation(req(method, "null"))).toBe(true);
      // Same host, other scheme or port, is another origin.
      expect(isCrossOriginMutation(req(method, "https://app.localhost"))).toBe(true);
    }
  });

  it("allows same-origin mutations, reads, and requests without an Origin header", () => {
    expect(isCrossOriginMutation(req("POST", APP))).toBe(false);
    expect(isCrossOriginMutation(req("POST"))).toBe(false);
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(isCrossOriginMutation(req(method, "https://evil.example"))).toBe(false);
    }
  });

  it("answers a cross-origin POST with 403 before any route runs", async () => {
    const user = await newUser();
    const token = tokenFrom(await startSession(db, user.id));
    const res = await fetchApp("/sign-out", {
      method: "POST",
      token,
      headers: { Origin: "https://evil.example" },
    });
    expect(res.status).toBe(403);
    expect(await sessionRow(token)).toBeDefined();
    // A creator host is covered too.
    const creator = await exports.default.fetch("http://shara.localhost/_theme", {
      method: "POST",
      headers: { Origin: "https://evil.example" },
    });
    expect(creator.status).toBe(403);
  });
});
