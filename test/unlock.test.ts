import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import { getDb } from "~/server/db/client";
import { uuidv7 } from "~/server/db/ids";
import { users } from "~/server/db/schema";
import { createResource, setResourceBlocks, setResourceStatus } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant } from "~/server/repo/tenants";
import { MAX_UNLOCKS, readUnlocks, UNLOCK_MAX_AGE, unlockCookie } from "~/server/unlock";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const SECRET = "SECRET-only-after-unlock";
const DAY = 24 * 60 * 60 * 1000;
const flipped = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);

async function creator() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `u-${user.id.slice(-12)}`;
  const tenant = await createTenant(ctx, { ownerUserId: user.id, handle, displayName: "Name" });
  return { handle, tenantId: tenant.id, scope: tenantScope(tenant.id) };
}

async function gatedResource(scope: ReturnType<typeof tenantScope>, title: string) {
  const row = await createResource(scope, db, { title });
  await setResourceBlocks(
    scope,
    db,
    row.id,
    [
      {
        id: "a",
        type: "paragraph",
        props: {},
        content: [{ type: "text" as const, text: "Open words", styles: {} }],
        children: [],
      },
      { id: "b", type: "prompt", props: { gated: true, text: `${SECRET} prompt` }, children: [] },
    ],
    1,
  );
  await setResourceStatus(scope, db, row.id, "published");
  return row;
}

// The name=value part of a Set-Cookie, as a browser would send it back.
const pair = (setCookie: string | null) => setCookie!.split(";")[0];
const withCookie = (cookie: string) =>
  new Request("http://x.localhost/", { headers: { Cookie: cookie } });
const visit = (handle: string, path: string, cookie?: string) =>
  exports.default.fetch(`http://${handle}.localhost${path}`, {
    headers: cookie ? { Cookie: cookie } : {},
  });

// Ids as the database makes them.
const T1 = uuidv7();
const T2 = uuidv7();
const R1 = uuidv7();
const R2 = uuidv7();

// Signs any body the way unlockCookie does (or without the prefix), to test what readUnlocks
// accepts from a validly signed cookie.
const b64 = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("=", "")
    .replaceAll("+", "-")
    .replaceAll("/", "_");

async function signed(payload: unknown, prefix = "zp_u.v1.") {
  const body = b64(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.COOKIE_HMAC_KEY),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(prefix + body));
  return `zp_u=${body}.${b64(new Uint8Array(sig))}`;
}

describe("zp_u cookie", () => {
  it("is host-only, HttpOnly, Secure, Lax, for 30 days, and round-trips", async () => {
    const setCookie = await unlockCookie(env, T1, [], R1);
    expect(setCookie).toMatch(/^zp_u=[\w-]+\.[\w-]{43}; /);
    const attrs = setCookie!.split("; ").slice(1);
    expect(attrs).toEqual([
      `Max-Age=${UNLOCK_MAX_AGE}`,
      "Path=/",
      "HttpOnly",
      "Secure",
      "SameSite=Lax",
    ]);
    expect(UNLOCK_MAX_AGE).toBe(30 * 24 * 60 * 60);
    expect(setCookie).not.toMatch(/domain/i);
    expect([...(await readUnlocks(withCookie(pair(setCookie)), env, T1))]).toEqual([R1]);
  });

  it("adds to the existing ids, newest last, keeping only the newest 50", async () => {
    const all = Array.from({ length: MAX_UNLOCKS + 5 }, () => uuidv7());
    let ids = new Set<string>();
    for (const id of all) {
      const setCookie = await unlockCookie(env, T1, ids, id);
      expect(pair(setCookie).length).toBeLessThan(4000);
      ids = await readUnlocks(withCookie(pair(setCookie)), env, T1);
    }
    expect(ids.size).toBe(MAX_UNLOCKS);
    expect([...ids][0]).toBe(all[5]);
    expect(ids.has(all.at(-1)!)).toBe(true);
    // Unlocking one again moves it to the newest end instead of duplicating it.
    const again = await unlockCookie(env, T1, ids, all[5]);
    const reread = [...(await readUnlocks(withCookie(pair(again)), env, T1))];
    expect(reread).toHaveLength(MAX_UNLOCKS);
    expect(reread.at(-1)).toBe(all[5]);
  });

  it("refuses to issue a cookie for an id that is not a uuid", async () => {
    await expect(unlockCookie(env, T1, [], "r1")).rejects.toThrow(/uuid/i);
    await expect(unlockCookie(env, "t1", [], R1)).rejects.toThrow(/uuid/i);
    await expect(unlockCookie(env, T1, ["x".repeat(200)], R1)).rejects.toThrow(/uuid/i);
  });

  it("rejects a tampered payload or signature", async () => {
    const value = pair(await unlockCookie(env, T1, [], R1)).slice("zp_u=".length);
    const [body, sig] = value.split(".");
    const forged = btoa(JSON.stringify({ t: T1, r: [R1, R2], exp: 4e9 }))
      .replaceAll("=", "")
      .replaceAll("+", "-")
      .replaceAll("/", "_");
    for (const bad of [
      `${forged}.${sig}`,
      `${flipped(body)}.${sig}`,
      `${body}.${flipped(sig)}`,
      `${body}.`,
      `${body}.${sig}.x`,
      "garbage",
      `${body}.${sig}`.padEnd(5000, "A"),
    ]) {
      expect((await readUnlocks(withCookie(`zp_u=${bad}`), env, T1)).size).toBe(0);
    }
  });

  it("reads only the first of two zp_u values in one header", async () => {
    const one = pair(await unlockCookie(env, T1, [], R1));
    const two = pair(await unlockCookie(env, T1, [], R2));
    expect([...(await readUnlocks(withCookie(`${one}; ${two}`), env, T1))]).toEqual([R1]);
    expect([...(await readUnlocks(withCookie(`${two}; ${one}`), env, T1))]).toEqual([R2]);
    // A bad first value is not rescued by a good second one.
    expect((await readUnlocks(withCookie(`zp_u=garbage; ${one}`), env, T1)).size).toBe(0);
  });

  it("rejects a validly signed payload of the wrong shape", async () => {
    const exp = Math.floor(Date.now() / 1000) + 60;
    expect(
      (await readUnlocks(withCookie(await signed({ t: T1, r: [R1], exp })), env, T1)).size,
    ).toBe(1);
    for (const payload of [
      { t: T1, r: R1, exp },
      { t: T1, r: { 0: R1 }, exp },
      { t: T1, r: [1, 2], exp },
      { t: T1, r: [R1, null], exp },
      { t: T1, r: [R1, "r2"], exp },
      { t: T1, r: [R1, "x".repeat(36)], exp },
      { t: "t1", r: [R1], exp },
      { t: T1, r: [R1], exp: String(exp) },
      { t: T1, r: Array.from({ length: MAX_UNLOCKS + 1 }, () => uuidv7()), exp },
      [T1, [R1], exp],
      "text",
    ]) {
      expect((await readUnlocks(withCookie(await signed(payload)), env, T1)).size).toBe(0);
    }
  });

  it("rejects a MAC made without the zp_u.v1. prefix", async () => {
    const exp = Math.floor(Date.now() / 1000) + 60;
    for (const prefix of ["", "zp_u.v2.", "other."]) {
      const cookie = await signed({ t: T1, r: [R1], exp }, prefix);
      expect((await readUnlocks(withCookie(cookie), env, T1)).size).toBe(0);
    }
  });

  it("rejects an expired cookie, from exp itself on", async () => {
    const issued = Date.now() - 31 * DAY;
    const cookie = pair(await unlockCookie(env, T1, [], R1, issued));
    expect((await readUnlocks(withCookie(cookie), env, T1, issued + 29 * DAY)).size).toBe(1);
    expect((await readUnlocks(withCookie(cookie), env, T1)).size).toBe(0);
    const expMs = (Math.floor(issued / 1000) + UNLOCK_MAX_AGE) * 1000;
    expect((await readUnlocks(withCookie(cookie), env, T1, expMs - 1)).size).toBe(1);
    expect((await readUnlocks(withCookie(cookie), env, T1, expMs)).size).toBe(0);
  });

  it("ignores another tenant's cookie and one signed with another key", async () => {
    const cookie = pair(await unlockCookie(env, T2, [], R1));
    expect((await readUnlocks(withCookie(cookie), env, T1)).size).toBe(0);
    const otherKey = { COOKIE_HMAC_KEY: "another-environment-key-0123456789abcdef" };
    const foreign = pair(await unlockCookie(otherKey, T1, [], R1));
    expect((await readUnlocks(withCookie(foreign), env, T1)).size).toBe(0);
  });

  it("fails closed without a key of 32 bytes, logging once", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const cookie = withCookie(pair(await unlockCookie(env, T1, [], R1)));
    for (const bad of [{}, { COOKIE_HMAC_KEY: "" }, { COOKIE_HMAC_KEY: "x".repeat(31) }]) {
      expect(await unlockCookie(bad, T1, [], R1)).toBeNull();
      expect((await readUnlocks(cookie, bad, T1)).size).toBe(0);
    }
    expect(log.mock.calls.length).toBeLessThanOrEqual(1);
    log.mockRestore();
  });
});

describe("gated blocks on <handle>.<root>/r/:slug", () => {
  it("are left out of the whole response without a covering cookie", async () => {
    const { handle, tenantId, scope } = await creator();
    await gatedResource(scope, "My Guide");
    const other = await gatedResource(scope, "Other Guide");
    // No cookie, and a valid cookie for another resource of the same tenant.
    const otherCookie = pair(await unlockCookie(env, tenantId, [], other.id));
    for (const cookie of [undefined, otherCookie]) {
      const res = await visit(handle, "/r/my-guide", cookie);
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
      const html = await res.text();
      expect(html).toContain("Open words");
      expect(html).toContain("data-locked");
      expect(html).not.toContain(SECRET);
      // Nor in the single-fetch data endpoint.
      const data = await visit(handle, "/r/my-guide.data", cookie);
      expect(await data.text()).not.toContain(SECRET);
    }
  });

  it("are rendered, uncached, when the cookie covers the resource", async () => {
    const { handle, tenantId, scope } = await creator();
    const row = await gatedResource(scope, "My Guide");
    const cookie = pair(await unlockCookie(env, tenantId, [], row.id));
    const res = await visit(handle, "/r/my-guide", `theme=dark; ${cookie}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("Vary")).toContain("Cookie");
    const html = await res.text();
    expect(html).toContain(`${SECRET} prompt`);
    expect(html).not.toContain("data-locked");
    const data = await visit(handle, "/r/my-guide.data", cookie);
    expect(data.headers.get("Cache-Control")).toBe("private, no-store");
    expect(data.headers.get("Vary")).toContain("Cookie");
    expect(await data.text()).toContain(`${SECRET} prompt`);
  });

  it("stay locked for another subdomain's or a tampered cookie", async () => {
    const a = await creator();
    const b = await creator();
    const row = await gatedResource(a.scope, "My Guide");
    // Minted for tenant B (even naming A's resource id), sent to A's host.
    const fromB = pair(await unlockCookie(env, b.tenantId, [], row.id));
    const valid = pair(await unlockCookie(env, a.tenantId, [], row.id));
    const tampered = valid.replace(/\.(.)/, (_, c: string) => `.${c === "A" ? "B" : "A"}`);
    for (const cookie of [fromB, tampered]) {
      const res = await visit(a.handle, "/r/my-guide", cookie);
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
      expect(await res.text()).not.toContain(SECRET);
    }
  });

  it("leave the profile cacheable and unchanged by the cookie", async () => {
    const { handle, tenantId, scope } = await creator();
    const row = await gatedResource(scope, "My Guide");
    const cookie = pair(await unlockCookie(env, tenantId, [], row.id));
    const res = await visit(handle, "/", cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(await res.text()).not.toContain(SECRET);
  });
});
