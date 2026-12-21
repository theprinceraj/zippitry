// The daily storage health check and the dashboard's banner (SPEC §6.4).
import { createScheduledController } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import worker from "../workers/app";

import { getDb } from "~/server/db/client";
import { storageConns, tenants, users } from "~/server/db/schema";
import * as multipart from "~/server/multipart";
import { tenantScope } from "~/server/repo/scope";
import { getStorageConn } from "~/server/repo/storage-conns";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";
import { saveConnection } from "~/server/storage";
import { encryptSecret } from "~/server/storage-crypto";
import { CHECK_CONNS, checkStorageConns, STORAGE_CHECK_CRON } from "~/server/storage-health";

const db = getDb(env.DB);
const APP = "http://app.localhost";
const KEY_ID = "c".repeat(32);
const SECRET = "d".repeat(64);
const BUCKET = "my-bucket";
const DAY_MS = 24 * 60 * 60 * 1000;

async function connected() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `h-${user.id.slice(-12)}`;
  const tenant = await createTenant(
    { db, kv: env.KV },
    { ownerUserId: user.id, handle, displayName: "C" },
  );
  const scope = tenantScope(tenant.id);
  const accountId = tenant.id.replaceAll("-", "");
  const keys = { accountId, bucket: BUCKET, accessKeyId: KEY_ID, secretAccessKey: SECRET };
  expect(await saveConnection(env, scope, db, keys, undefined)).toBe(true);
  const cookie = (await startSession(db, user.id)).split(";")[0];
  return { tenantId: tenant.id, handle, scope, accountId, cookie, keys };
}
type Workspace = Awaited<ReturnType<typeof connected>>;

const connOf = (ws: Workspace) => getStorageConn(ws.scope, db);
const setConn = (ws: Workspace, values: Partial<typeof storageConns.$inferInsert>) =>
  db.update(storageConns).set(values).where(eq(storageConns.tenantId, ws.tenantId));

const s3Error = (status: number, code: string) =>
  new Response(`<Error><Code>${code}</Code></Error>`, { status });

// Each bucket answers as `answers` says for its account, NoSuchKey by default.
let answers = new Map<string, () => Response | Promise<Response>>();
let asked: string[] = [];
let ranges: (string | null)[] = [];
let said: string[] = [];
beforeEach(async () => {
  // Only this test's connections are listed.
  await db.delete(storageConns);
  answers = new Map();
  asked = [];
  ranges = [];
  said = [];
  vi.spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    said.push(JSON.stringify(line));
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!url.host.endsWith(".r2.cloudflarestorage.com")) throw new Error(`unexpected ${url.host}`);
    if (!request.headers.get("Authorization")?.includes(`${KEY_ID}/`)) {
      throw new Error("not signed with the creator's key");
    }
    const account = url.host.split(".")[0];
    asked.push(`${request.method} ${account}${url.pathname}`);
    ranges.push(request.headers.get("Range"));
    return (await answers.get(account)?.()) ?? s3Error(404, "NoSuchKey");
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  if (said.some((line) => line.includes(SECRET))) throw new Error("the secret got out");
});

describe("the storage health check", () => {
  it("asks each bucket for the probe object with its own key, and keeps a working one ok", async () => {
    const ws = await connected();
    const now = Date.now() + DAY_MS;
    await checkStorageConns(env, db, now);
    expect(asked).toEqual([`GET ${ws.accountId}/${BUCKET}/.zippitry-probe`]);
    // A probe object left behind is not read whole.
    expect(ranges).toEqual(["bytes=0-0"]);
    expect(await connOf(ws)).toMatchObject({
      status: "ok",
      lastError: null,
      lastCheckedAt: new Date(now),
    });
  });

  it("marks a connection broken when the bucket refuses on two runs in a row", async () => {
    const refusals = {
      unauthorized: () => s3Error(401, "Unauthorized"),
      denied: () => s3Error(403, "AccessDenied"),
      signature: () => s3Error(403, "SignatureDoesNotMatch"),
      no_bucket: () => s3Error(404, "NoSuchBucket"),
    };
    for (const [problem, answer] of Object.entries(refusals)) {
      const ws = await connected();
      answers.set(ws.accountId, answer);
      await checkStorageConns(env, db);
      // Not yet: the key may have changed seconds before the run.
      expect(await connOf(ws)).toMatchObject({ status: "ok", lastError: problem });
      await checkStorageConns(env, db);
      expect(await connOf(ws)).toMatchObject({ status: "broken", lastError: problem });
    }
  });

  it("forgets a single refusal once the bucket answers, also across unclear runs", async () => {
    const ws = await connected();
    answers.set(ws.accountId, () => s3Error(401, "Unauthorized"));
    await checkStorageConns(env, db);
    answers.delete(ws.accountId);
    await checkStorageConns(env, db);
    expect(await connOf(ws)).toMatchObject({ status: "ok", lastError: null });
    answers.set(ws.accountId, () => s3Error(401, "Unauthorized"));
    await checkStorageConns(env, db);
    expect((await connOf(ws))?.status).toBe("ok");
    // No answer in between is no answer: the next refusal confirms the first.
    answers.set(ws.accountId, () => s3Error(503, "ServiceUnavailable"));
    await checkStorageConns(env, db);
    expect(await connOf(ws)).toMatchObject({ status: "ok", lastError: "unauthorized" });
    answers.set(ws.accountId, () => s3Error(401, "Unauthorized"));
    await checkStorageConns(env, db);
    expect((await connOf(ws))?.status).toBe("broken");
  });

  it("records the others when checking one connection throws", async () => {
    const [bad, good] = [await connected(), await connected()];
    // Signing then fails before any request.
    const real = multipart.bucketSigner;
    vi.spyOn(multipart, "bucketSigner").mockImplementation((account, ...rest) => {
      if (account === bad.accountId) throw new TypeError("cannot sign");
      return real(account, ...rest);
    });
    const now = Date.now() + DAY_MS;
    await checkStorageConns(env, db, now);
    const lastCheckedAt = new Date(now);
    expect(await connOf(bad)).toMatchObject({ status: "ok", lastError: null, lastCheckedAt });
    expect(await connOf(good)).toMatchObject({ status: "ok", lastError: null, lastCheckedAt });
    expect(asked).toEqual([`GET ${good.accountId}/${BUCKET}/.zippitry-probe`]);
    expect(said.some((line) => line.includes("storage check of a connection failed"))).toBe(true);
  });

  it("changes nothing but the time on a timeout, a network error, a 5xx or no S3 code", async () => {
    const unclear = [
      // In front of the bucket: a Cloudflare error or challenge page.
      () => new Response("<html>Just a moment...</html>", { status: 403 }),
      () => new Response(null, { status: 401 }),
      () => Promise.reject(new DOMException("timed out", "TimeoutError")),
      () => Promise.reject(new TypeError("network connection lost")),
      () => s3Error(500, "InternalError"),
      () => new Response("Bad Gateway", { status: 502 }),
      () => s3Error(503, "ServiceUnavailable"),
    ];
    for (const answer of unclear) {
      const ok = await connected();
      const broken = await connected();
      await setConn(broken, { status: "broken", lastError: "unauthorized" });
      answers.set(ok.accountId, answer);
      answers.set(broken.accountId, answer);
      const now = Date.now() + DAY_MS;
      await checkStorageConns(env, db, now);
      const lastCheckedAt = new Date(now);
      expect(await connOf(ok)).toMatchObject({ status: "ok", lastError: null, lastCheckedAt });
      expect(await connOf(broken)).toMatchObject({
        status: "broken",
        lastError: "unauthorized",
        lastCheckedAt,
      });
    }
  });

  it("sets a broken connection ok again once its bucket answers", async () => {
    const ws = await connected();
    answers.set(ws.accountId, () => s3Error(401, "Unauthorized"));
    await checkStorageConns(env, db);
    await checkStorageConns(env, db);
    expect((await connOf(ws))?.status).toBe("broken");
    answers.delete(ws.accountId);
    await checkStorageConns(env, db);
    expect(await connOf(ws)).toMatchObject({ status: "ok", lastError: null });
    // A probe object left behind answers too.
    answers.set(ws.accountId, () => new Response("z", { status: 206 }));
    await checkStorageConns(env, db);
    expect((await connOf(ws))?.status).toBe("ok");
  });

  it("leaves a connection whose files are being moved alone", async () => {
    const ws = await connected();
    await setConn(ws, { status: "migrating" });
    const before = await connOf(ws);
    await checkStorageConns(env, db);
    expect(asked).toEqual([]);
    expect(await connOf(ws)).toEqual(before);
  });

  it("does not overwrite a connection saved again while it was being checked", async () => {
    const ws = await connected();
    await setConn(ws, { lastError: "unauthorized" });
    answers.set(ws.accountId, async () => {
      expect(await saveConnection(env, ws.scope, db, ws.keys, await connOf(ws))).toBe(true);
      return s3Error(401, "Unauthorized");
    });
    await checkStorageConns(env, db);
    expect(await connOf(ws)).toMatchObject({ status: "ok", lastError: null });
  });

  it("checks those checked longest ago first, and says when it is behind", async () => {
    const [a, b, c] = [await connected(), await connected(), await connected()];
    const now = Date.now();
    await setConn(a, { lastCheckedAt: new Date(now - DAY_MS) });
    await setConn(b, { lastCheckedAt: null });
    await setConn(c, { lastCheckedAt: new Date(now - 2 * DAY_MS) });
    await checkStorageConns(env, db, now, 2);
    const accounts = asked.map((line) => line.split(" ")[1].split("/")[0]);
    expect(new Set(accounts)).toEqual(new Set([b.accountId, c.accountId]));
    expect(accounts).toHaveLength(2);
    expect(said.some((line) => line.includes("storage check is behind"))).toBe(true);
    // The next run takes the one left.
    asked = [];
    await checkStorageConns(env, db, now + DAY_MS, 2);
    expect(asked[0]).toContain(a.accountId);
  });

  it("runs on its own cron within the Free plan's 50 D1 queries and 50 subrequests", async () => {
    // Written directly, since connecting each one would take too long.
    const owners = await db
      .insert(users)
      .values(Array.from({ length: CHECK_CONNS + 1 }, () => ({ name: "Creator" })))
      .returning();
    for (const owner of owners) {
      const handle = `b-${owner.id.slice(-12)}`;
      const [tenant] = await db
        .insert(tenants)
        .values({ ownerUserId: owner.id, handle, displayName: "C" })
        .returning();
      await db.insert(storageConns).values({
        tenantId: tenant.id,
        cfAccountId: tenant.id.replaceAll("-", ""),
        bucket: BUCKET,
        accessKeyId: KEY_ID,
        ...(await encryptSecret(env, tenant.id, SECRET)),
      });
    }
    const prepare = vi.spyOn(env.DB, "prepare");
    const batch = vi.spyOn(env.DB, "batch");
    const scheduledTime = Date.now() + DAY_MS;
    await worker.scheduled(
      createScheduledController({ scheduledTime, cron: STORAGE_CHECK_CRON }),
      env,
    );
    const batched = batch.mock.calls.reduce((sum, [statements]) => sum + statements.length, 0);
    const queries = prepare.mock.calls.length - batched + batch.mock.calls.length;
    expect(asked).toHaveLength(CHECK_CONNS);
    expect(queries).toBe(2);
    const checked = await db
      .select()
      .from(storageConns)
      .where(eq(storageConns.lastCheckedAt, new Date(scheduledTime)));
    expect(checked).toHaveLength(CHECK_CONNS);
  });

  it("is not run by the hourly sweep's cron", async () => {
    await connected();
    await worker.scheduled(
      createScheduledController({ scheduledTime: Date.now(), cron: "0 * * * *" }),
      env,
    );
    expect(asked).toEqual([]);
  });
});

const page = async (ws: Workspace, url = `${APP}/settings`) =>
  (await exports.default.fetch(url, { headers: { Cookie: ws.cookie } })).text();
describe("the dashboard banner", () => {
  const BANNER = "Your Cloudflare storage stopped working";

  it("shows Reconnect while the workspace's own connection is broken, and only then", async () => {
    const ws = await connected();
    const other = await connected();
    expect(await page(ws)).not.toContain(BANNER);
    answers.set(ws.accountId, () => s3Error(403, "AccessDenied"));
    await checkStorageConns(env, db);
    expect(await page(ws)).not.toContain(BANNER);
    await checkStorageConns(env, db);
    const html = await page(ws);
    expect(html).toContain(BANNER);
    expect(html).toMatch(/<a[^>]*href="\/storage"[^>]*>Reconnect<\/a>/);
    // On every dashboard page, and only the broken workspace's.
    expect(await page(ws, `${APP}/stats`)).toContain(BANNER);
    // The storage page says why.
    expect(await page(ws, `${APP}/storage`)).toContain(
      "may no longer read and write in the bucket",
    );
    expect(await page(other)).not.toContain(BANNER);
    // Never on the creator's public page.
    expect(await page(ws, `http://${ws.handle}.localhost/`)).not.toContain(BANNER);
    answers.delete(ws.accountId);
    await checkStorageConns(env, db);
    expect(await page(ws)).not.toContain(BANNER);
  });
});
