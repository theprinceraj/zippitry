import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import * as oauth from "oauth4webapi";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cloudflareConfig } from "~/server/cloudflare";
import { getDb } from "~/server/db/client";
import { fileDeletions, storageConns, tenants, users } from "~/server/db/schema";
import { takeOAuthState } from "~/server/oauth-state";
import { createFile } from "~/server/repo/files";
import { createResource } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { getStorageConn, saveStorageConn } from "~/server/repo/storage-conns";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";
import { corsApiRule, PROBE_TRIES } from "~/server/storage";
import { canEncrypt, decryptSecret, encryptSecret } from "~/server/storage-crypto";

const db = getDb(env.DB);
const APP = "http://app.localhost";
const CALLBACK = `${APP}/auth/cloudflare/callback`;
const OAUTH = "https://dash.cloudflare.com/oauth2";
const API = "https://api.cloudflare.com/client/v4";
// What JOBS answers a send with.
const QUEUED = { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
const ALL_SCOPES = "account-settings.read workers-r2.write account-api-tokens.write";
const A = "a".repeat(32);
const B = "b".repeat(32);
const KEY_ID = "c".repeat(32);
const TOKEN_VALUE = "cfat_minted-token-value";
const ACCESS_TOKEN = "cf-oauth-access-token";
const CODE = "cf-oauth-code";
const PASTED_SECRET = "d".repeat(64);

const sha256Hex = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

async function workspace(status: "active" | "suspended" = "active") {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `s-${user.id.slice(-12)}`;
  const tenant = await createTenant(
    { db, kv: env.KV },
    { ownerUserId: user.id, handle, displayName: "Name", status },
  );
  const cookie = (await startSession(db, user.id)).split(";")[0];
  return { user, tenant, handle, cookie, scope: tenantScope(tenant.id) };
}
type Workspace = Awaited<ReturnType<typeof workspace>>;

const connOf = ({ scope }: Workspace) => getStorageConn(scope, db);

// A file in the creator's own bucket.
async function addByoFile({ scope }: Workspace) {
  const resource = await createResource(scope, db, { title: "R" });
  await createFile(scope, db, {
    resourceId: resource.id,
    location: "byo",
    objectKey: "k",
    name: "a.txt",
    size: 1,
    mime: "text/plain",
  });
}

const get = (path: string, cookie = "") =>
  exports.default.fetch(`${APP}${path}`, { redirect: "manual", headers: { Cookie: cookie } });

const post = (form: Record<string, string>, cookie: string, origin: string | null = APP) =>
  exports.default.fetch(`${APP}/storage`, {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: cookie, ...(origin && { Origin: origin }) },
    body: new URLSearchParams(form),
  });

// Presses Connect; returns the authorize URL and state.
async function start({ cookie }: Workspace, account?: string) {
  const res = await post({ intent: "connect", ...(account && { account }) }, cookie);
  expect(res.status).toBe(302);
  const url = new URL(res.headers.get("Location") ?? "");
  const state = url.searchParams.get("state") ?? "";
  expect(res.headers.getSetCookie()).toContain(
    `__Host-oauth=${state}; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax`,
  );
  return { url, state };
}

// Comes back from Cloudflare. Returns where the browser is sent.
async function callback(
  { cookie }: { cookie: string },
  state: string,
  { query = `code=${CODE}`, oauthCookie = state }: { query?: string; oauthCookie?: string } = {},
) {
  const res = await get(
    `/auth/cloudflare/callback?${query}&state=${state}`,
    `${cookie}; __Host-oauth=${oauthCookie}`,
  );
  expect(res.headers.getSetCookie()).toContain(
    "__Host-oauth=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax",
  );
  return res.headers.get("Location") ?? "";
}

type Call = { method: string; url: string; body: string; headers: Headers };
type Reply = Response | undefined;

const apiOk = (result: unknown = {}) => Response.json({ success: true, errors: [], result });
const apiError = (status: number, code: number) =>
  Response.json({ success: false, errors: [{ code, message: "no" }], result: null }, { status });
const s3Error = (status: number, code: string) =>
  new Response(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`, { status });

// Mocks Cloudflare's OAuth, REST and S3 endpoints with a small working account. `override` may
// answer a call first; a call to anywhere else fails the test.
function mockCloudflare({
  scope = ALL_SCOPES,
  accounts = [{ id: A, name: "Main" }],
  override = () => undefined,
}: {
  scope?: string;
  accounts?: { id: string; name: string }[];
  override?: (call: Call) => Reply;
} = {}) {
  const calls: Call[] = [];
  let probe = "";
  const wait = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const body = await request.text();
    const call = { method: request.method, url: request.url, body, headers: request.headers };
    calls.push(call);
    const { method, url } = call;
    if (url.includes("r2.cloudflarestorage.com") && method === "PUT" && url.endsWith("-probe")) {
      probe = body;
    }
    const overridden = override(call);
    if (overridden) return overridden;
    if (url === `${OAUTH}/token`) {
      return Response.json({
        access_token: ACCESS_TOKEN,
        token_type: "bearer",
        expires_in: 3599,
        scope,
      });
    }
    if (url === `${OAUTH}/revoke`) return new Response(null, { status: 200 });
    if (url.startsWith(`${API}/accounts?`)) return apiOk(accounts);
    if (url.endsWith("/tokens")) return apiOk({ id: KEY_ID, value: TOKEN_VALUE });
    if (url.includes("/tokens?")) return apiOk([]);
    if (url.startsWith(API)) return apiOk();
    if (new URL(url).hostname.endsWith(".r2.cloudflarestorage.com")) {
      if (new URL(url).searchParams.has("cors")) {
        return method === "GET" ? s3Error(404, "NoSuchCORSConfiguration") : new Response(null);
      }
      return new Response(method === "GET" ? probe : null);
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const find = (method: string, part: string) =>
    calls.filter((c) => c.method === method && c.url.includes(part));
  return { calls, find, wait, revokes: () => find("POST", "/oauth2/revoke") };
}

const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});

// Neither a page nor a log may hold any of these.
async function expectNoSecrets(text: string) {
  const derived = await sha256Hex(TOKEN_VALUE);
  for (const secret of [ACCESS_TOKEN, TOKEN_VALUE, CODE, derived, PASTED_SECRET, KEY_ID]) {
    expect(text).not.toContain(secret);
  }
}

const connValues = (bucket: string, cfAccountId = A) => ({
  cfAccountId,
  bucket,
  accessKeyId: KEY_ID,
  secretCt: "ct",
  secretIv: crypto.randomUUID(),
  keyVersion: 1,
});

async function connected() {
  const ws = await workspace();
  const { state } = await start(ws);
  mockCloudflare();
  await callback(ws, state);
  vi.restoreAllMocks();
  const conn = await connOf(ws);
  if (!conn) throw new Error("not connected");
  return { ws, conn };
}

// The Worker and the tests share `env`, so a test can take a setting away.
async function without(name: "STORAGE_KEK" | "CLOUDFLARE_CLIENT_ID", run: () => Promise<void>) {
  const before = env[name];
  Object.assign(env, { [name]: "" });
  try {
    await run();
  } finally {
    Object.assign(env, { [name]: before });
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("storage secrets", () => {
  it("round-trips with a new IV each time and no plaintext", async () => {
    const one = await encryptSecret(env, "t1", PASTED_SECRET);
    const two = await encryptSecret(env, "t1", PASTED_SECRET);
    expect(one.keyVersion).toBe(1);
    expect(one.secretIv).not.toBe(two.secretIv);
    expect(one.secretCt).not.toBe(two.secretCt);
    expect(JSON.stringify(one)).not.toContain(PASTED_SECRET);
    expect(await decryptSecret(env, "t1", one)).toBe(PASTED_SECRET);
  });

  it("does not decrypt for another tenant, key or key version, or when changed", async () => {
    const sealed = await encryptSecret(env, "t1", PASTED_SECRET);
    await expect(decryptSecret(env, "t2", sealed)).rejects.toThrow("Decryption failed");
    const otherKey = { STORAGE_KEK: btoa("x".repeat(32)) };
    await expect(decryptSecret(otherKey, "t1", sealed)).rejects.toThrow("Decryption failed");
    await expect(decryptSecret(env, "t1", { ...sealed, keyVersion: 2 })).rejects.toThrow(
      "key version 2",
    );
    const flipped = (sealed.secretCt.startsWith("A") ? "B" : "A") + sealed.secretCt.slice(1);
    await expect(decryptSecret(env, "t1", { ...sealed, secretCt: flipped })).rejects.toThrow(
      "Decryption failed",
    );
  });

  it("is off without a 32-byte base64 key", () => {
    quiet();
    for (const STORAGE_KEK of [undefined, "", "not base64!", btoa("short")]) {
      expect(canEncrypt({ STORAGE_KEK })).toBe(false);
    }
    expect(canEncrypt(env)).toBe(true);
  });
});

describe("the storage page", () => {
  it("says that uploads go to the bucket only when they do", async () => {
    const { ws } = await connected();
    const page = async () => (await get("/storage", ws.cookie)).text();
    const texts = ["New uploads go to this bucket", "count toward this"];
    const switched = await page();
    for (const text of texts) expect(switched).toContain(text);
    // Connected by a version that did not switch the mode yet.
    await db.update(tenants).set({ storageMode: "trial" }).where(eq(tenants.id, ws.tenant.id));
    const trial = await page();
    expect(trial).toContain("Connected");
    for (const text of texts) expect(trial).not.toContain(text);
  });
});

describe("storage connections", () => {
  it("belong to one workspace", async () => {
    const [mine, other] = [await workspace(), await workspace()];
    await saveStorageConn(mine.scope, db, connValues("mine"), undefined);
    expect(await connOf(other)).toBeUndefined();
    await addByoFile(other);
    // The other workspace's files do not block mine.
    const next = connValues("mine-2");
    expect(await saveStorageConn(mine.scope, db, next, await connOf(mine))).toBe(true);
    expect((await connOf(mine))?.bucket).toBe("mine-2");
    expect(await connOf(other)).toBeUndefined();
  });

  it("keep their bucket while files are in it, and may get a new key", async () => {
    const ws = await workspace();
    await saveStorageConn(ws.scope, db, connValues("first"), undefined);
    await addByoFile(ws);
    const first = await connOf(ws);
    expect(await saveStorageConn(ws.scope, db, connValues("second"), first)).toBe(false);
    expect(await saveStorageConn(ws.scope, db, connValues("first", B), first)).toBe(false);
    const newKey = { ...connValues("first"), secretCt: "new" };
    expect(await saveStorageConn(ws.scope, db, newKey, first)).toBe(true);
    expect(await connOf(ws)).toMatchObject({ bucket: "first", cfAccountId: A, secretCt: "new" });
  });

  it("are saved only over the row that was read before", async () => {
    const ws = await workspace();
    expect(await saveStorageConn(ws.scope, db, connValues("one"), undefined)).toBe(true);
    const one = await connOf(ws);
    // Started when nothing was connected.
    expect(await saveStorageConn(ws.scope, db, connValues("two"), undefined)).toBe(false);
    expect(await saveStorageConn(ws.scope, db, connValues("three"), one)).toBe(true);
    expect(await saveStorageConn(ws.scope, db, connValues("four"), one)).toBe(false);
    expect((await connOf(ws))?.bucket).toBe("three");
  });

  it("switch uploads to the bucket with the save, and only if it is saved", async () => {
    const ws = await workspace();
    const mode = async () =>
      (await db.select().from(tenants).where(eq(tenants.id, ws.tenant.id)))[0].storageMode;
    const other = await workspace();
    await saveStorageConn(ws.scope, db, connValues("one"), undefined);
    expect(await mode()).toBe("byo");
    const one = await connOf(ws);
    // Set back by hand: a save that loses must not switch it again.
    await db.update(tenants).set({ storageMode: "trial" }).where(eq(tenants.id, ws.tenant.id));
    expect(await saveStorageConn(ws.scope, db, connValues("one"), undefined)).toBe(false);
    expect(await mode()).toBe("trial");
    expect(await saveStorageConn(ws.scope, db, connValues("one"), one)).toBe(true);
    expect(await mode()).toBe("byo");
    const [theirs] = await db.select().from(tenants).where(eq(tenants.id, other.tenant.id));
    expect(theirs.storageMode).toBe("trial");
  });

  it("drop the deletions waiting in a bucket only when it is swapped for another", async () => {
    const [ws, other] = [await workspace(), await workspace()];
    const queued = async ({ tenant }: Workspace) => {
      const where = eq(fileDeletions.tenantId, tenant.id);
      const rows = await db
        .select()
        .from(fileDeletions)
        .where(where)
        .orderBy(fileDeletions.location);
      return rows.map((row) => row.location);
    };
    for (const { tenant } of [ws, other]) {
      for (const location of ["trial", "byo"] as const) {
        const id = crypto.randomUUID();
        const deleteAfter = new Date();
        const row = { id, tenantId: tenant.id, location, objectKey: id, size: 1, deleteAfter };
        await db.insert(fileDeletions).values(row);
      }
    }
    await saveStorageConn(ws.scope, db, connValues("one"), undefined);
    const one = await connOf(ws);
    // Lost to another connect, and the same bucket with a new key.
    expect(await saveStorageConn(ws.scope, db, connValues("two"), undefined)).toBe(false);
    expect(await saveStorageConn(ws.scope, db, connValues("one"), one)).toBe(true);
    expect(await saveStorageConn(ws.scope, db, connValues("two"), one)).toBe(false);
    expect(await queued(ws)).toEqual(["byo", "trial"]);
    expect(await saveStorageConn(ws.scope, db, connValues("two"), await connOf(ws))).toBe(true);
    expect(await queued(ws)).toEqual(["trial"]);
    expect(await queued(other)).toEqual(["byo", "trial"]);
  });
});

describe("starting Connect Cloudflare", () => {
  it("sends the creator to Cloudflare with PKCE, state and only the needed scopes", async () => {
    const ws = await workspace();
    const { url, state } = await start(ws, B);
    expect(url.origin + url.pathname).toBe(`${OAUTH}/auth`);
    const params = url.searchParams;
    expect(params.get("client_id")).toBe("test-cf-client");
    expect(params.get("redirect_uri")).toBe(CALLBACK);
    expect(params.get("scope")).toBe(ALL_SCOPES);
    expect(params.get("code_challenge_method")).toBe("S256");
    const request = new Request(`${CALLBACK}?state=${state}`, {
      headers: { Cookie: `__Host-oauth=${state}` },
    });
    const flow = await takeOAuthState(env.KV, "cloudflare", request, ws.user.id);
    expect(flow?.accountId).toBe(B);
    expect(params.get("code_challenge")).toBe(
      await oauth.calculatePKCECodeChallenge(flow?.codeVerifier ?? ""),
    );
  });

  it("needs a session, the page's own Origin and an active workspace", async () => {
    const ws = await workspace();
    const form = { intent: "connect" };
    expect((await post(form, "")).headers.get("Location")).toMatch(/^\/login/);
    for (const origin of [null, "http://evil.localhost", "http://localhost"]) {
      expect((await post(form, ws.cookie, origin)).status).toBe(403);
    }
    const suspended = await workspace("suspended");
    expect((await post(form, suspended.cookie)).status).toBe(403);
    expect((await post({ intent: "other" }, ws.cookie)).status).toBe(400);
  });

  it("has a config only with a client id; the secret is optional", () => {
    expect(cloudflareConfig({ CLOUDFLARE_CLIENT_SECRET: "s" })).toBeNull();
    expect(cloudflareConfig({ CLOUDFLARE_CLIENT_ID: "id" })?.clientSecret).toBe("");
  });
});

describe("/auth/cloudflare/callback", () => {
  it("creates the bucket, its CORS and a key for it alone, probes, saves and revokes", async () => {
    const ws = await workspace();
    const { state } = await start(ws);
    const cf = mockCloudflare();
    const send = vi.spyOn(env.JOBS, "send").mockResolvedValue(QUEUED);
    expect(await callback(ws, state)).toBe("/storage?connected=1");
    expect(send).toHaveBeenCalledWith({ kind: "migrate-trial", tenantId: ws.tenant.id }, {});

    const conn = await connOf(ws);
    const bucket = conn?.bucket ?? "";
    expect(bucket).toMatch(new RegExp(`^zippitry-${ws.handle}-[0-9a-f]{8}$`));
    expect(conn).toMatchObject({ cfAccountId: A, accessKeyId: KEY_ID, status: "ok" });
    expect(conn?.lastCheckedAt).not.toBeNull();
    // The S3 secret is the SHA-256 of the token's value, stored only encrypted.
    const secret = await sha256Hex(TOKEN_VALUE);
    expect(JSON.stringify(conn)).not.toContain(secret);
    expect(conn && (await decryptSecret(env, ws.tenant.id, conn))).toBe(secret);
    // New uploads go to the bucket from now on.
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, ws.tenant.id));
    expect(tenant.storageMode).toBe("byo");

    // PKCE without a client secret, since none is set.
    const token = new URLSearchParams(cf.find("POST", "/oauth2/token")[0].body);
    expect(token.get("code")).toBe(CODE);
    expect(token.get("client_id")).toBe("test-cf-client");
    expect(token.get("code_verifier")).toMatch(/^[\w-]{43}$/);
    expect(token.get("client_secret")).toBeNull();

    const account = `${API}/accounts/${A}`;
    expect(cf.find("POST", "/r2/buckets")[0]).toMatchObject({
      url: `${account}/r2/buckets`,
      body: JSON.stringify({ name: bucket }),
    });
    const [cors] = cf.find("PUT", "/cors");
    expect(cors.url).toBe(`${account}/r2/buckets/${bucket}/cors`);
    expect(JSON.parse(cors.body)).toEqual({
      rules: [
        {
          allowed: { origins: [APP], methods: ["GET", "PUT", "HEAD"], headers: ["Content-Type"] },
          exposeHeaders: ["ETag"],
          maxAgeSeconds: 3600,
        },
      ],
    });
    const [minted] = cf.find("POST", "/tokens");
    expect(JSON.parse(minted.body)).toMatchObject({
      policies: [
        {
          effect: "allow",
          resources: { [`com.cloudflare.edge.r2.bucket.${A}_default_${bucket}`]: "*" },
          permission_groups: [{ id: "2efd5506f9c8494dacb1fa10a3e7d5b6" }],
        },
      ],
    });
    const probe = `https://${A}.r2.cloudflarestorage.com/${bucket}/.zippitry-probe`;
    expect(cf.calls.filter((c) => c.url === probe).map((c) => c.method)).toEqual([
      "PUT",
      "GET",
      "DELETE",
    ]);

    // Revoked once, last.
    expect(cf.revokes()).toHaveLength(1);
    expect(cf.calls.at(-1)?.url).toBe(`${OAUTH}/revoke`);
    expect(new URLSearchParams(cf.revokes()[0].body).get("token")).toBe(ACCESS_TOKEN);

    const html = await (await get("/storage?connected=1", ws.cookie)).text();
    expect(html).toContain("Your bucket is connected.");
    expect(html).toContain(bucket);
    await expectNoSecrets(html);
    expect(html).not.toContain(conn?.secretCt);
  });

  it("creates nothing and offers Connect again when the scope was left off", async () => {
    const ws = await workspace();
    for (const scope of ["account-settings.read workers-r2.write", ""]) {
      const { state } = await start(ws);
      const cf = mockCloudflare({ scope });
      const location = await callback(ws, state);
      expect(location).toBe("/storage?error=missing_permission");
      expect(cf.calls.map((c) => c.url)).toEqual([`${OAUTH}/token`, `${OAUTH}/revoke`]);
      vi.restoreAllMocks();
      const html = await (await get(location, ws.cookie)).text();
      expect(html).toContain("switch on “Account API Tokens Write”");
      expect(html).toContain("Try again");
    }
    expect(await connOf(ws)).toBeUndefined();
  });

  it("shows a picker for several accounts, then connects the chosen one", async () => {
    const ws = await workspace();
    const accounts = [
      { id: A, name: "Main" },
      { id: B, name: "Side project" },
    ];
    const first = await start(ws);
    let cf = mockCloudflare({ accounts });
    const location = await callback(ws, first.state);
    expect(location).toMatch(/^\/storage\?pick=[0-9a-f-]{36}$/);
    expect(cf.find("POST", "/r2/buckets")).toEqual([]);
    expect(cf.revokes()).toHaveLength(1);
    vi.restoreAllMocks();

    const html = await (await get(location, ws.cookie)).text();
    expect(html).toContain("Side project");
    expect(html).toContain(`value="${B}"`);
    // Another workspace cannot read the list.
    const other = await workspace();
    expect(await (await get(location, other.cookie)).text()).not.toContain("Side project");

    const second = await start(ws, B);
    cf = mockCloudflare({ accounts });
    expect(await callback(ws, second.state)).toBe("/storage?connected=1");
    expect((await connOf(ws))?.cfAccountId).toBe(B);
    expect(cf.revokes()).toHaveLength(1);
  });

  it("says so when no account was shared", async () => {
    const ws = await workspace();
    const { state } = await start(ws);
    const cf = mockCloudflare({ accounts: [] });
    expect(await callback(ws, state)).toBe("/storage?error=no_account");
    expect(cf.revokes()).toHaveLength(1);
  });

  it("explains how to turn on R2, with a retry", async () => {
    const ws = await workspace();
    const { state } = await start(ws);
    quiet();
    const cf = mockCloudflare({
      override: ({ url, method }) =>
        method === "POST" && url.endsWith("/r2/buckets") ? apiError(403, 10042) : undefined,
    });
    const location = await callback(ws, state);
    expect(location).toBe("/storage?error=r2_off");
    expect(cf.revokes()).toHaveLength(1);
    expect(await connOf(ws)).toBeUndefined();
    const html = await (await get(location, ws.cookie)).text();
    expect(html).toContain("turned on in that Cloudflare account");
    expect(html).toContain("https://dash.cloudflare.com/?to=/:account/r2/overview");
    expect(html).toContain("Try again");
  });

  it("says which role is missing and who can help, and removes the new bucket", async () => {
    const ws = await workspace();
    const { state } = await start(ws);
    quiet();
    const cf = mockCloudflare({
      override: ({ url, method }) =>
        method === "POST" && url.endsWith("/tokens") ? apiError(403, 9109) : undefined,
    });
    const location = await callback(ws, state);
    expect(location).toBe("/storage?error=missing_token_role");
    expect(cf.find("DELETE", "/r2/buckets/zippitry-")).toHaveLength(1);
    expect(cf.revokes()).toHaveLength(1);
    const html = await (await get(location, ws.cookie)).text();
    expect(html).toContain("Super Administrator or API Token Provisioning role");
  });

  // Every step that can fail: where the creator lands, and that the grant is given back.
  it.each<[string, (call: Call) => Reply, string]>([
    [
      "listing accounts",
      ({ url }) => (url.includes("/accounts?") ? apiError(500, 1) : undefined),
      "provider_failed",
    ],
    [
      "a malformed account id",
      ({ url }) => (url.includes("/accounts?") ? apiOk([{ id: "../evil", name: "x" }]) : undefined),
      "provider_failed",
    ],
    [
      "creating the bucket without the role",
      ({ url }) => (url.endsWith("/r2/buckets") ? apiError(403, 10000) : undefined),
      "missing_r2_role",
    ],
    [
      "setting CORS",
      ({ url }) => (url.endsWith("/cors") ? apiError(500, 10001) : undefined),
      "provider_failed",
    ],
    [
      "an unreachable API",
      ({ url }) => {
        if (url.endsWith("/tokens")) throw new TypeError("network");
        return undefined;
      },
      "provider_failed&leftover=1",
    ],
    [
      "a token without a value",
      ({ url }) => (url.endsWith("/tokens") ? apiOk({ id: KEY_ID }) : undefined),
      "provider_failed",
    ],
    [
      "the probe's PUT",
      ({ url, method }) =>
        url.endsWith("-probe") && method === "PUT" ? s3Error(403, "AccessDenied") : undefined,
      "probe_failed",
    ],
    [
      "the probe's GET answering other bytes",
      ({ url, method }) =>
        url.endsWith("-probe") && method === "GET" ? new Response("other") : undefined,
      "probe_failed",
    ],
    [
      "the probe's DELETE",
      ({ url, method }) =>
        url.endsWith("-probe") && method === "DELETE" ? s3Error(403, "AccessDenied") : undefined,
      "probe_failed",
    ],
  ])("revokes the grant and saves nothing when %s fails", async (step, override, error) => {
    const ws = await workspace();
    const { state } = await start(ws);
    const log = quiet();
    const cf = mockCloudflare({ override });
    const location = await callback(ws, state);
    expect(location).toBe(`/storage?error=${error}`);
    expect(cf.revokes()).toHaveLength(1);
    expect(cf.calls.at(-1)?.url).toBe(`${OAUTH}/revoke`);
    expect(await connOf(ws)).toBeUndefined();
    await expectNoSecrets(JSON.stringify(log.mock.calls));
    await expectNoSecrets(await (await get(location, ws.cookie)).text());
    // What was made is removed again: the key first, then the bucket.
    const made = cf.find("POST", "/r2/buckets").length > 0 && error !== "missing_r2_role";
    expect(cf.find("DELETE", "/r2/buckets/")).toHaveLength(made ? 1 : 0);
    const hasKey = error === "probe_failed" || step === "a token without a value";
    expect(cf.find("DELETE", `/tokens/${KEY_ID}`)).toHaveLength(hasKey ? 1 : 0);
  });

  it("retries the probe while the new key answers 401", async () => {
    const ws = await workspace();
    const { state } = await start(ws);
    let refusals = 3;
    const cf = mockCloudflare({
      override: ({ url }) =>
        url.endsWith("-probe") && refusals-- > 0 ? s3Error(401, "Unauthorized") : undefined,
    });
    expect(await callback(ws, state)).toBe("/storage?connected=1");
    expect(cf.find("PUT", "-probe")).toHaveLength(4);
    expect(cf.wait).toHaveBeenCalledTimes(3);
  });

  it("gives up on a key that keeps answering 401", async () => {
    const ws = await workspace();
    const { state } = await start(ws);
    quiet();
    const cf = mockCloudflare({
      override: ({ url }) => (url.endsWith("-probe") ? s3Error(401, "Unauthorized") : undefined),
    });
    expect(await callback(ws, state)).toBe("/storage?error=probe_failed");
    expect(cf.find("PUT", "-probe")).toHaveLength(PROBE_TRIES);
    expect(cf.revokes()).toHaveLength(1);
  });

  it("finds and deletes a key and bucket whose creation answers were lost", async () => {
    const ws = await workspace();
    quiet();
    const lostKey = "f".repeat(32);
    let name = "";
    const first = await start(ws);
    let cf = mockCloudflare({
      override: ({ url, method, body }) => {
        if (method === "POST" && url.endsWith("/tokens")) {
          name = /"name":"([^"]+)"/.exec(body)?.[1] ?? "";
          throw new TypeError("network");
        }
        if (!url.includes("/tokens?")) return undefined;
        return apiOk([
          { id: KEY_ID, name: "theirs" },
          { id: lostKey, name },
        ]);
      },
    });
    expect(await callback(ws, first.state)).toBe("/storage?error=provider_failed");
    expect(name).toMatch(/^zippitry-key-/);
    expect(cf.find("DELETE", "/tokens/").map((c) => c.url)).toEqual([
      `${API}/accounts/${A}/tokens/${lostKey}`,
    ]);
    expect(cf.find("DELETE", "/r2/buckets/")).toHaveLength(1);
    vi.restoreAllMocks();

    // A bucket that is not there may still be in the making.
    quiet();
    const second = await start(ws);
    cf = mockCloudflare({
      override: ({ url, method }) => {
        if (url.endsWith("/r2/buckets")) throw new TypeError("network");
        return method === "DELETE" ? apiError(404, 10006) : undefined;
      },
    });
    expect(await callback(ws, second.state)).toBe("/storage?error=provider_failed&leftover=1");
    expect(cf.find("DELETE", "/r2/buckets/zippitry-")).toHaveLength(1);
    expect(cf.revokes()).toHaveLength(1);
    vi.restoreAllMocks();

    // So may a key that is not listed.
    quiet();
    const third = await start(ws);
    cf = mockCloudflare({
      override: ({ url }) => {
        if (url.endsWith("/tokens")) throw new TypeError("network");
        return undefined;
      },
    });
    expect(await callback(ws, third.state)).toBe("/storage?error=provider_failed&leftover=1");
    expect(cf.find("DELETE", "/r2/buckets/zippitry-")).toHaveLength(1);
  });

  it("keeps a connection that was saved although D1's answer was lost", async () => {
    const prepare = env.DB.prepare.bind(env.DB);
    const batch = env.DB.batch.bind(env.DB);
    const attempt = async (writes: boolean, readable: boolean) => {
      const ws = await workspace();
      const { state } = await start(ws);
      quiet();
      const cf = mockCloudflare();
      let saving = false;
      let lost = false;
      const spies = [
        vi.spyOn(env.DB, "prepare").mockImplementation((query) => {
          if (lost && !readable && query.includes('from "storage_conns"'))
            throw new Error("D1 down");
          saving ||= query.startsWith('insert into "storage_conns"');
          return prepare(query);
        }),
        vi.spyOn(env.DB, "batch").mockImplementation(async (statements) => {
          if (!saving || lost) return batch(statements);
          lost = true;
          if (writes) await batch(statements);
          throw new Error("D1 answer lost");
        }),
      ];
      const location = await callback(ws, state);
      for (const spy of spies) spy.mockRestore();
      const deleted = cf.calls.filter(
        ({ method, url }) => method === "DELETE" && !url.endsWith("-probe"),
      );
      const revoked = cf.revokes().length;
      vi.restoreAllMocks();
      return { location, deleted: deleted.length, revoked, saved: Boolean(await connOf(ws)) };
    };
    expect(await attempt(true, true)).toEqual({
      location: "/storage?connected=1",
      deleted: 0,
      revoked: 1,
      saved: true,
    });
    expect(await attempt(false, true)).toEqual({
      location: "/storage?error=provider_failed",
      deleted: 2,
      revoked: 1,
      saved: false,
    });
    // Not known whether it was saved: nothing it may use is deleted.
    expect(await attempt(true, false)).toEqual({
      location: "/storage?error=provider_failed&leftover=1",
      deleted: 0,
      revoked: 1,
      saved: true,
    });
  });

  it("says what may remain when cleaning up fails", async () => {
    const ws = await workspace();
    const { state } = await start(ws);
    quiet();
    const cf = mockCloudflare({
      override: ({ url, method }) => {
        if (url.endsWith("-probe")) return s3Error(403, "AccessDenied");
        return method === "DELETE" ? apiError(500, 1) : undefined;
      },
    });
    const location = await callback(ws, state);
    expect(location).toBe("/storage?error=probe_failed&leftover=1");
    // The bucket is tried even though the key could not be deleted.
    expect(cf.find("DELETE", "/r2/buckets/")).toHaveLength(1);
    expect(cf.revokes()).toHaveLength(1);
    const html = await (await get(location, ws.cookie)).text();
    expect(html).toContain("“zippitry-” may remain in your Cloudflare account");
  });

  it("stops in time to undo and revoke, and caps each request by what is left", async () => {
    const ws = await workspace();
    const { state } = await start(ws);
    quiet();
    const began = Date.now();
    let passed = 0;
    vi.spyOn(Date, "now").mockImplementation(() => began + passed);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const limits: [string, number][] = [];
    const cf = mockCloudflare({
      override: ({ url, method }) => {
        limits.push([`${method} ${url}`, passed + Number(timeout.mock.lastCall?.[0])]);
        if (url.endsWith("-probe")) {
          // A slow network: each try takes 6 s.
          passed += 6000;
          return s3Error(401, "Unauthorized");
        }
        // Undoing is slow too, and uses up its time on the key.
        if (method === "DELETE") passed += 7000;
        return undefined;
      },
    });
    expect(await callback(ws, state)).toBe("/storage?error=probe_failed&leftover=1");
    expect(cf.find("PUT", "-probe")).toHaveLength(3);
    expect(cf.find("DELETE", "/tokens/")).toHaveLength(1);
    expect(cf.revokes()).toHaveLength(1);
    const tooLate = limits.filter(([call, ends]) => {
      if (call.endsWith("/revoke")) return ends > 28_000;
      return ends > (call.startsWith("DELETE") ? 24_000 : 17_000);
    });
    expect(tooLate).toEqual([]);
  });

  it("connects only the account that was picked", async () => {
    const ws = await workspace();
    for (const accounts of [
      [{ id: B, name: "Other" }],
      [
        { id: B, name: "Other" },
        { id: "9".repeat(32), name: "Third" },
      ],
    ]) {
      const { state } = await start(ws, A);
      const cf = mockCloudflare({ accounts });
      const location = await callback(ws, state);
      expect(location).toBe("/storage?error=wrong_account");
      expect(cf.find("POST", "/r2/buckets")).toEqual([]);
      expect(cf.revokes()).toHaveLength(1);
      vi.restoreAllMocks();
      expect(await (await get(location, ws.cookie)).text()).toContain("shared another");
    }
    expect(await connOf(ws)).toBeUndefined();
  });

  it("undoes the slower of two overlapping connects", async () => {
    const ws = await workspace();
    const { state } = await start(ws);
    quiet();
    const winner = connValues("winner");
    let saving: Promise<boolean> | undefined;
    const cf = mockCloudflare({
      override: ({ url, method }) => {
        // Another tab finishes while this one is probing.
        if (method === "PUT" && url.endsWith("-probe")) {
          saving = saveStorageConn(ws.scope, db, winner, undefined);
        }
        return undefined;
      },
    });
    const location = await callback(ws, state);
    expect(await saving).toBe(true);
    expect(location).toBe("/storage?error=changed");
    expect((await connOf(ws))?.bucket).toBe("winner");
    expect(cf.find("DELETE", "/r2/buckets/zippitry-")).toHaveLength(1);
    expect(cf.find("DELETE", `/tokens/${KEY_ID}`)).toHaveLength(1);
  });

  it("stays connected when only the revoke fails", async () => {
    const ws = await workspace();
    const { state } = await start(ws);
    const log = quiet();
    mockCloudflare({
      override: ({ url }) =>
        url.endsWith("/revoke") ? new Response("no", { status: 500 }) : undefined,
    });
    expect(await callback(ws, state)).toBe("/storage?connected=1");
    expect(log).toHaveBeenCalled();
    await expectNoSecrets(JSON.stringify(log.mock.calls));
  });

  it("refuses a flow from another browser, another user, a used state or another provider", async () => {
    const ws = await workspace();
    const other = await workspace();
    quiet();
    const cf = mockCloudflare();
    const badState = "/storage?error=bad_state";
    const a = await start(ws);
    expect(await callback(ws, a.state, { oauthCookie: "else" })).toBe(badState);
    expect(await callback(other, a.state)).toBe(badState);
    expect(await callback(ws, a.state)).toBe(badState);
    const x = await get("/auth/x", ws.cookie);
    const xState = new URL(x.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    expect(await callback(ws, xState)).toBe(badState);
    expect(cf.calls).toEqual([]);
  });

  it("handles a cancelled consent, a failed exchange and a lost session", async () => {
    const ws = await workspace();
    quiet();
    const cancelled = await start(ws);
    expect(await callback(ws, cancelled.state, { query: "error=access_denied" })).toBe(
      "/storage?error=cancelled",
    );
    const failed = await start(ws);
    mockCloudflare({
      override: ({ url }) =>
        url.endsWith("/token")
          ? Response.json({ error: "invalid_grant" }, { status: 400 })
          : undefined,
    });
    expect(await callback(ws, failed.state)).toBe("/storage?error=provider_failed");
    const signedOut = await start(ws);
    expect(await callback({ cookie: "" }, signedOut.state)).toBe("/login?redirectTo=%2Fstorage");
  });

  it("does nothing for a workspace suspended meanwhile", async () => {
    const ws = await workspace();
    const { state } = await start(ws);
    await db.update(tenants).set({ status: "suspended" }).where(eq(tenants.id, ws.tenant.id));
    const cf = mockCloudflare();
    expect(await callback(ws, state)).toBe("/storage");
    expect(cf.calls).toEqual([]);
  });
});

describe("reconnecting", () => {
  it("reuses the bucket with a new key and keeps the creator's other CORS rules", async () => {
    const { ws, conn } = await connected();
    await addByoFile(ws);
    const newKey = "e".repeat(32);
    const theirs = { id: "theirs", allowed: { origins: ["https://x.com"], methods: ["GET"] } };
    const { state } = await start(ws);
    const cf = mockCloudflare({
      override: (call) => {
        if (call.url.endsWith("/tokens")) return apiOk({ id: newKey, value: "other" });
        if (call.url.endsWith("/cors") && call.method === "GET") return apiOk({ rules: [theirs] });
        return undefined;
      },
    });
    expect(await callback(ws, state)).toBe("/storage?connected=1");
    expect(await connOf(ws)).toMatchObject({ bucket: conn.bucket, accessKeyId: newKey });
    expect(cf.find("POST", "/r2/buckets")).toEqual([]);
    expect(JSON.parse(cf.find("PUT", "/cors")[0].body)).toEqual({
      rules: [theirs, corsApiRule(APP)],
    });
  });

  it("makes the bucket again only when Cloudflare says it is gone", async () => {
    const { ws, conn } = await connected();
    quiet();
    const reconnect = async (status: number) => {
      const { state } = await start(ws);
      const cf = mockCloudflare({
        override: ({ url, method }) =>
          method === "GET" && url.endsWith(`/r2/buckets/${conn.bucket}`)
            ? apiError(status, 1)
            : undefined,
      });
      const location = await callback(ws, state);
      const created = cf.find("POST", "/r2/buckets").map((c): unknown => JSON.parse(c.body));
      vi.restoreAllMocks();
      return { location, created };
    };
    expect(await reconnect(500)).toEqual({
      location: "/storage?error=provider_failed",
      created: [],
    });
    expect(await reconnect(404)).toEqual({
      location: "/storage?connected=1",
      created: [{ name: conn.bucket }],
    });
  });

  it("leaves the CORS alone when our rule is there in another order, and else only adds", async () => {
    const { ws } = await connected();
    const ours = corsApiRule(APP);
    const reordered = {
      maxAgeSeconds: 3600,
      exposeHeaders: ["etag"],
      id: "1",
      allowed: { headers: ["content-type"], methods: ["PUT", "HEAD", "GET"], origins: [APP] },
    };
    // The creator's own: same origin and methods, another max age.
    const similar = { ...ours, maxAgeSeconds: 60 };
    const reconnect = async (rules: object[]) => {
      const { state } = await start(ws);
      const cf = mockCloudflare({
        override: (call) =>
          call.url.endsWith("/cors") && call.method === "GET" ? apiOk({ rules }) : undefined,
      });
      expect(await callback(ws, state)).toBe("/storage?connected=1");
      const puts = cf.find("PUT", "/cors").map((c): unknown => JSON.parse(c.body));
      vi.restoreAllMocks();
      return puts;
    };
    expect(await reconnect([similar, reordered])).toEqual([]);
    expect(await reconnect([similar])).toEqual([{ rules: [similar, ours] }]);
  });

  it("never deletes a bucket that was there before, and keeps the old connection", async () => {
    const { ws, conn } = await connected();
    const { state } = await start(ws);
    quiet();
    const cf = mockCloudflare({
      override: ({ url }) => (url.endsWith("-probe") ? s3Error(403, "AccessDenied") : undefined),
    });
    expect(await callback(ws, state)).toBe("/storage?error=probe_failed");
    expect(cf.find("DELETE", "/r2/buckets/")).toEqual([]);
    expect(await connOf(ws)).toEqual(conn);
  });

  it("refuses another account while files are in the bucket, and allows it otherwise", async () => {
    const { ws, conn } = await connected();
    const accounts = [{ id: B, name: "Other" }];
    await addByoFile(ws);
    const refused = await start(ws);
    const cf = mockCloudflare({ accounts });
    expect(await callback(ws, refused.state)).toBe("/storage?error=in_use");
    expect(cf.find("POST", "/r2/buckets")).toEqual([]);
    expect(cf.revokes()).toHaveLength(1);
    expect(await connOf(ws)).toEqual(conn);
    vi.restoreAllMocks();

    const { ws: empty } = await connected();
    const { state } = await start(empty);
    mockCloudflare({ accounts });
    expect(await callback(empty, state)).toBe("/storage?connected=1");
    expect((await connOf(empty))?.cfAccountId).toBe(B);
  });
});

describe("pasting keys", () => {
  const keys = {
    intent: "keys",
    accountId: A,
    bucket: "my-bucket",
    accessKeyId: KEY_ID,
    secretAccessKey: PASTED_SECRET,
  };

  it("probes the bucket, sets its CORS and saves the keys encrypted", async () => {
    const ws = await workspace();
    const cf = mockCloudflare();
    const send = vi.spyOn(env.JOBS, "send").mockResolvedValue(QUEUED);
    const res = await post({ ...keys, accountId: ` ${A.toUpperCase()} ` }, ws.cookie);
    expect(res.headers.get("Location")).toBe("/storage?connected=1");
    // Then its trial files move (SPEC §6.4).
    expect(send).toHaveBeenCalledWith({ kind: "migrate-trial", tenantId: ws.tenant.id }, {});
    const conn = await connOf(ws);
    expect(conn).toMatchObject({ cfAccountId: A, bucket: "my-bucket", accessKeyId: KEY_ID });
    expect(conn && (await decryptSecret(env, ws.tenant.id, conn))).toBe(PASTED_SECRET);
    // Only ever the account's own S3 host.
    for (const call of cf.calls) {
      expect(new URL(call.url).host).toBe(`${A}.r2.cloudflarestorage.com`);
    }
    const [cors] = cf.find("PUT", "?cors");
    expect(cors.body).toContain(`<AllowedOrigin>${APP}</AllowedOrigin>`);
    for (const method of ["GET", "PUT", "HEAD"]) {
      expect(cors.body).toContain(`<AllowedMethod>${method}</AllowedMethod>`);
    }
    expect(cors.body).toContain("<AllowedHeader>Content-Type</AllowedHeader>");
    expect(cors.body).toContain("<ExposeHeader>ETag</ExposeHeader>");
  });

  it("keeps the creator's CORS rules, and changes nothing when ours is there", async () => {
    const ws = await workspace();
    const theirs =
      "<CORSRule><AllowedOrigin>https://x.com</AllowedOrigin><AllowedMethod>GET</AllowedMethod></CORSRule>";
    let stored = `<CORSConfiguration>${theirs}</CORSConfiguration>`;
    const override = ({ url, method, body }: Call) => {
      if (!url.includes("?cors")) return undefined;
      if (method === "PUT") stored = body;
      return new Response(method === "GET" ? stored : null);
    };
    const cf = mockCloudflare({ override });
    await post(keys, ws.cookie);
    expect(stored).toContain(theirs);
    expect(stored).toContain(APP);
    await post(keys, ws.cookie);
    expect(cf.find("PUT", "?cors")).toHaveLength(1);
  });

  it("shows the exact CORS policy when the key may not set it", async () => {
    const ws = await workspace();
    mockCloudflare({
      override: ({ url }) => (url.includes("?cors") ? s3Error(403, "AccessDenied") : undefined),
    });
    const location = (await post(keys, ws.cookie)).headers.get("Location") ?? "";
    expect(location).toBe("/storage?connected=cors");
    const html = (await (await get(location, ws.cookie)).text()).replaceAll("&quot;", '"');
    expect(html).toContain("One more step");
    const shown = /<pre[^>]*>([\s\S]*?)<\/pre>/.exec(html)?.[1] ?? "";
    expect(JSON.parse(shown)).toEqual([
      {
        AllowedOrigins: [APP],
        AllowedMethods: ["GET", "PUT", "HEAD"],
        AllowedHeaders: ["Content-Type"],
        ExposeHeaders: ["ETag"],
        MaxAgeSeconds: 3600,
      },
    ]);
    await expectNoSecrets(html);
  });

  it.each([
    ["accountId", "evil.example.com/"],
    ["accountId", `${A}.evil.com#`],
    ["accountId", "169.254.169.254"],
    ["bucket", "../other"],
    ["bucket", "a/b"],
    ["bucket", "ab"],
    ["bucket", "Bucket?x"],
    ["accessKeyId", "short"],
    ["secretAccessKey", TOKEN_VALUE],
  ])("sends nothing for a bad %s (%s)", async (name, value) => {
    const ws = await workspace();
    const cf = mockCloudflare();
    const res = await post({ ...keys, [name]: value }, ws.cookie);
    expect(res.status).toBe(400);
    expect(cf.calls).toEqual([]);
    await expectNoSecrets(await res.text());
    expect(await connOf(ws)).toBeUndefined();
  });

  it.each([
    [403, "SignatureDoesNotMatch", "doesn&#x27;t belong to that access key ID"],
    [403, "AccessDenied", "may not read and write in that bucket"],
    [404, "NoSuchBucket", "no such bucket"],
    [401, "Unauthorized", "doesn&#x27;t know this key"],
    [500, "InternalError", "didn&#x27;t work"],
  ])("explains a probe answered %i %s", async (status, code, message) => {
    const ws = await workspace();
    const log = quiet();
    mockCloudflare({
      override: ({ url }) => (url.endsWith("-probe") ? s3Error(status, code) : undefined),
    });
    const res = await post(keys, ws.cookie);
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain(message);
    await expectNoSecrets(html);
    await expectNoSecrets(JSON.stringify(log.mock.calls));
    expect(await connOf(ws)).toBeUndefined();
  });

  it("refuses another bucket while files are in the connected one", async () => {
    const ws = await workspace();
    mockCloudflare();
    await post(keys, ws.cookie);
    await addByoFile(ws);
    expect((await post({ ...keys, bucket: "another" }, ws.cookie)).status).toBe(409);
    expect((await post(keys, ws.cookie)).status).toBe(302);
    expect((await connOf(ws))?.bucket).toBe("my-bucket");
  });

  it("needs the page's own Origin and an active workspace", async () => {
    const cf = mockCloudflare();
    const ws = await workspace();
    expect((await post(keys, ws.cookie, null)).status).toBe(403);
    expect((await post(keys, (await workspace("suspended")).cookie)).status).toBe(403);
    expect(cf.calls).toEqual([]);
  });
});

describe("/storage", () => {
  it("is for signed-in creators on app.<root>", async () => {
    expect((await get("/storage")).headers.get("Location")).toBe("/login?redirectTo=%2Fstorage");
    expect((await exports.default.fetch("http://localhost/storage")).status).toBe(404);
    expect((await exports.default.fetch("http://localhost/auth/cloudflare/callback")).status).toBe(
      404,
    );
  });

  it("names the switch before the redirect and shows trial usage", async () => {
    const ws = await workspace();
    const used = 10 * 1024 * 1024;
    await db.update(tenants).set({ trialBytesUsed: used }).where(eq(tenants.id, ws.tenant.id));
    const res = await get("/storage", ws.cookie);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const html = await res.text();
    expect(html).toContain("<strong>Account API Tokens Write</strong>");
    expect(html).toContain("Not connected");
    expect(html).toContain("10.0 MB of 50.0 MB used");
    expect(html).toContain("Paste keys by hand");
    expect(await (await get("/", ws.cookie)).text()).toContain('href="/storage"');
  });

  it("shows a broken connection as Reconnect", async () => {
    const ws = await workspace();
    mockCloudflare();
    await post(
      {
        intent: "keys",
        accountId: A,
        bucket: "my-bucket",
        accessKeyId: KEY_ID,
        secretAccessKey: PASTED_SECRET,
      },
      ws.cookie,
    );
    await db
      .update(storageConns)
      .set({ status: "broken" })
      .where(eq(storageConns.tenantId, ws.tenant.id));
    const html = await (await get("/storage?connected=1", ws.cookie)).text();
    expect(html).toContain("Not working");
    expect(html).not.toContain("Your bucket is connected.");
    expect(html).toContain(">Reconnect</button>");
  });

  it("is read-only while suspended and ignores unknown error codes", async () => {
    const suspended = await workspace("suspended");
    const html = await (await get("/storage", suspended.cookie)).text();
    expect(html).toContain("This workspace is suspended, so its storage cannot be changed.");
    expect(html).not.toContain("Connect with these keys");
    const ws = await workspace();
    expect((await get("/storage?error=constructor", ws.cookie)).status).toBe(200);
    expect((await get("/storage?pick=nonsense", ws.cookie)).status).toBe(200);
  });
});

describe("configuration", () => {
  it("turns connecting off without STORAGE_KEK", async () => {
    quiet();
    const ws = await workspace();
    await without("STORAGE_KEK", async () => {
      const html = await (await get("/storage", ws.cookie)).text();
      expect(html).toContain("set up yet");
      expect(html).not.toContain("Connect with these keys");
      expect((await post({ intent: "connect" }, ws.cookie)).status).toBe(503);
      expect((await post({ intent: "keys" }, ws.cookie)).status).toBe(503);
    });
  });

  it("offers only pasting without the OAuth client", async () => {
    const ws = await workspace();
    await without("CLOUDFLARE_CLIENT_ID", async () => {
      const html = await (await get("/storage", ws.cookie)).text();
      expect(html).toContain("Connect with these keys");
      expect(html).not.toContain("<strong>Account API Tokens Write</strong>");
      expect((await post({ intent: "connect" }, ws.cookie)).status).toBe(503);
    });
  });

  it("authenticates with the client secret when there is one", async () => {
    const ws = await workspace();
    Object.assign(env, { CLOUDFLARE_CLIENT_SECRET: "cf-client-secret" });
    try {
      const { state } = await start(ws);
      const cf = mockCloudflare();
      expect(await callback(ws, state)).toBe("/storage?connected=1");
      for (const call of [...cf.find("POST", "/oauth2/token"), ...cf.revokes()]) {
        expect(call.headers.get("Authorization")).toMatch(/^Basic /);
      }
    } finally {
      Object.assign(env, { CLOUDFLARE_CLIENT_SECRET: undefined });
    }
  });
});
