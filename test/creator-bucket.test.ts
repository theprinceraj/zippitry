// Files in the creator's own bucket (SPEC §6.3), next to trial files from before connecting.
import { AwsClient } from "aws4fetch";
import { createScheduledController } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { and, eq, like } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BUNDLE_MAX_BYTES } from "~/components/editor/files-context";
import { getDb } from "~/server/db/client";
import { fileDeletions, files, sessions, storageConns, tenants, users } from "~/server/db/schema";
import { CRON_MIGRATIONS_HOUR } from "~/server/migrate";
import { PART_SIZE_BYTES } from "~/server/multipart";
import { DELETION_BATCH_SIZE, reserveFile } from "~/server/repo/files";
import { createResource, setResourceBlocks, setResourceStatus } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { SWEEP_BATCH_SIZE, SWEEP_BATCHES } from "~/server/repo/sessions";
import { getStorageConn } from "~/server/repo/storage-conns";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";
import { saveConnection } from "~/server/storage";
import { checkStorageConns } from "~/server/storage-health";
import {
  BYO_DELETE_TRIES,
  BYO_UNAVAILABLE,
  CRON_BATCHES,
  CRON_BYO_SUBREQUESTS,
  CRON_BYO_TENANTS,
  MAX_FILE_BYTES,
  MULTIPART_GRACE_MS,
  REQUEST_BATCHES,
  REQUEST_BYO_SUBREQUESTS,
  sweepUploads,
  TRIAL_QUOTA_BYTES,
  UPLOAD_GRACE_MS,
} from "~/server/uploads";

import worker from "../workers/app";

const db = getDb(env.DB);
const APP = "http://app.localhost";
const MB = 1024 * 1024;
const KEY_ID = "c".repeat(32);
const SECRET = "d".repeat(64);
const BUCKET = "my-bucket";
const DAY_MS = 24 * 60 * 60 * 1000;
const FILE_LIST = { id: "f", type: "fileList", props: { gated: false }, children: [] };

// A workspace with a published resource that lists its files for everyone, on trial storage.
async function workspace() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `o-${user.id.slice(-12)}`;
  const tenant = await createTenant(
    { db, kv: env.KV },
    { ownerUserId: user.id, handle, displayName: "C" },
  );
  const cookie = (await startSession(db, user.id)).split(";")[0];
  const scope = tenantScope(tenant.id);
  const resource = await createResource(scope, db, { title: "Guide" });
  await setResourceBlocks(scope, db, resource.id, [FILE_LIST], 1);
  await setResourceStatus(scope, db, resource.id, "published");
  // Each workspace has its own Cloudflare account.
  const accountId = tenant.id.replaceAll("-", "");
  return { tenantId: tenant.id, handle, scope, cookie, id: resource.id, accountId };
}
type Workspace = Awaited<ReturnType<typeof workspace>>;

async function connect({ scope, accountId }: Workspace, bucket = BUCKET) {
  const keys = { accountId, bucket, accessKeyId: KEY_ID, secretAccessKey: SECRET };
  expect(await saveConnection(env, scope, db, keys, await getStorageConn(scope, db))).toBe(true);
}
async function connected() {
  const ws = await workspace();
  await connect(ws);
  return ws;
}

// The creators' buckets: path-style object names with their sizes, behind R2's S3 API.
const objects = new Map<string, number>();
type Sent = { method: string; url: URL; path: string };
let sent: Sent[] = [];
let refuse: (request: Sent) => Response | undefined = () => undefined;
const pathOf = (url: URL) => `${url.host}${decodeURIComponent(url.pathname)}`;
const s3Error = (status: number, code: string) =>
  new Response(`<Error><Code>${code}</Code></Error>`, { status });

// Everything logged and answered in a test, checked after it.
let said: string[] = [];
beforeEach(() => {
  said = [];
  objects.clear();
  sent = [];
  refuse = () => undefined;
  vi.spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    said.push(`log ${JSON.stringify(line)}`);
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const call = { method: request.method, url, path: pathOf(url) };
    if (!url.host.endsWith(".r2.cloudflarestorage.com")) throw new Error(`unexpected ${url.host}`);
    // Our own signature, with the creator's key and never the trial one.
    const credential =
      url.searchParams.get("X-Amz-Credential") ?? request.headers.get("Authorization");
    if (!credential?.includes(`${KEY_ID}/`)) throw new Error("not signed with the creator's key");
    sent.push(call);
    const refused = refuse(call);
    if (refused) return refused;
    if (url.searchParams.has("uploads")) return new Response("<UploadId>up-1</UploadId>");
    if (url.searchParams.has("uploadId")) return new Response(null, { status: 200 });
    if (call.method === "HEAD") {
      const size = objects.get(call.path);
      if (size === undefined) return new Response(null, { status: 404 });
      return new Response(null, { headers: { "Content-Length": String(size) } });
    }
    if (call.method === "DELETE") {
      objects.delete(call.path);
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected ${call.method} ${call.path}`);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  // Whatever happened, no log line or answer holds the secret, and no log line a signed URL.
  if (said.some((text) => text.includes(SECRET))) throw new Error("the secret got out");
  if (said.some((text) => text.startsWith("log ") && text.includes("X-Amz-Signature"))) {
    throw new Error("a signed URL was logged");
  }
});

type Reply = {
  fileId?: string;
  url?: string;
  partSize?: number;
  headers?: Record<string, string>;
  file?: { id: string; size: number };
  files?: { id: string; url: string }[];
  error?: string;
};
async function post(ws: Workspace, fields: Record<string, string>, resourceId = ws.id) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  const res = await exports.default.fetch(`${APP}/resources/${resourceId}/files`, {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: ws.cookie },
    body,
  });
  const json: Reply = await res.json();
  said.push(JSON.stringify(json));
  return { status: res.status, json };
}
const start = (ws: Workspace, size: number, name = "a.zip") =>
  post(ws, { intent: "start", name, size: String(size), mime: "application/zip" });

const fileRow = async (id: string) => (await db.select().from(files).where(eq(files.id, id)))[0];
const deletionRow = async (id: string) =>
  (await db.select().from(fileDeletions).where(eq(fileDeletions.id, id)))[0];
const bytesUsed = async ({ tenantId }: Workspace) =>
  (await db.select().from(tenants).where(eq(tenants.id, tenantId)))[0].trialBytesUsed;
const age = (id: string, ms: number) =>
  db
    .update(files)
    .set({ createdAt: new Date(Date.now() - ms) })
    .where(eq(files.id, id));

// Uploads a file wherever the workspace stores now, standing in for the browser's PUT.
async function upload(ws: Workspace, size = 10, name = "a.zip") {
  const { status, json } = await start(ws, size, name);
  expect(status).toBe(200);
  const id = json.fileId!;
  const row = await fileRow(id);
  if (row.location === "byo") objects.set(pathOf(new URL(json.url!)), size);
  else await env.TRIAL_BUCKET.put(row.objectKey, new Uint8Array(size));
  expect((await post(ws, { intent: "complete", fileId: id })).status).toBe(200);
  return id;
}
const objectPath = async (ws: Workspace, id: string) =>
  `${ws.accountId}.r2.cloudflarestorage.com/${BUCKET}/${(await fileRow(id)).objectKey}`;

const download = (ws: Workspace, id: string) =>
  exports.default.fetch(`http://${ws.handle}.localhost/d/${id}`, { redirect: "manual" });

async function answer(ws: Workspace, id: string) {
  const res = await download(ws, id);
  const [location, cache] = [res.headers.get("Location"), res.headers.get("Cache-Control")];
  return { status: res.status, location, cache, body: await res.text() };
}

// Whether R2, knowing the creator's secret, accepts the URL for this request.
async function accepts(signedUrl: string, method: string, headers: Record<string, string> = {}) {
  const url = new URL(signedUrl);
  const given = url.searchParams.get("X-Amz-Signature");
  const datetime = url.searchParams.get("X-Amz-Date")!;
  for (const name of ["Algorithm", "Credential", "Date", "SignedHeaders", "Signature"]) {
    url.searchParams.delete(`X-Amz-${name}`);
  }
  const client = new AwsClient({
    accessKeyId: KEY_ID,
    secretAccessKey: SECRET,
    service: "s3",
    region: "auto",
  });
  const aws = { signQuery: true, allHeaders: true, datetime };
  const again = await client.sign(url, { method, headers, aws });
  return new URL(again.url).searchParams.get("X-Amz-Signature") === given;
}

// What can be wrong with a connection, as the database shows it.
const BROKEN = {
  missing: (ws: Workspace) => db.delete(storageConns).where(eq(storageConns.tenantId, ws.tenantId)),
  marked: (ws: Workspace) =>
    db.update(storageConns).set({ status: "broken" }).where(eq(storageConns.tenantId, ws.tenantId)),
  undecryptable: (ws: Workspace) =>
    db.update(storageConns).set({ secretCt: "AAAA" }).where(eq(storageConns.tenantId, ws.tenantId)),
};

describe("uploading to the creator's bucket", () => {
  it("signs the PUT with the creator's key, for their bucket, without calling it", async () => {
    const ws = await connected();
    const { status, json } = await start(ws, 1234, "guide v2.zip");
    expect(status).toBe(200);
    const key = `zippitry/files/${json.fileId}/guide v2.zip`;
    expect(await fileRow(json.fileId!)).toMatchObject({
      tenantId: ws.tenantId,
      location: "byo",
      objectKey: key,
      status: "uploading",
      uploadId: null,
    });
    const url = new URL(json.url!);
    expect(pathOf(url)).toBe(`${ws.accountId}.r2.cloudflarestorage.com/${BUCKET}/${key}`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
    const headers = { "Content-Length": "1234", "Content-Type": "application/zip" };
    expect(await accepts(json.url!, "PUT", headers)).toBe(true);
    expect(await accepts(json.url!, "PUT", { ...headers, "Content-Length": "1235" })).toBe(false);
    expect(sent).toEqual([]);
    expect(await bytesUsed(ws)).toBe(0);
  });

  it("confirms by a HEAD in that bucket and never counts toward the trial quota", async () => {
    const ws = await connected();
    await db.update(tenants).set({ trialBytesUsed: 7 }).where(eq(tenants.id, ws.tenantId));
    const { json } = await start(ws, 60 * MB);
    const complete = { intent: "complete", fileId: json.fileId! };
    // Nothing stored yet.
    expect((await post(ws, complete)).status).toBe(409);
    objects.set(pathOf(new URL(json.url!)), 60 * MB);
    const done = await post(ws, complete);
    expect(done).toMatchObject({ status: 200, json: { file: { size: 60 * MB } } });
    expect(sent.map((r) => r.method)).toEqual(["HEAD", "HEAD"]);
    expect(await bytesUsed(ws)).toBe(7);
  });

  it("takes files of up to 2 GB", async () => {
    const ws = await connected();
    const over = await start(ws, MAX_FILE_BYTES + 1);
    expect(over).toMatchObject({ status: 413, json: { error: "A file can be at most 2 GB." } });
    expect(sent).toEqual([]);
    expect((await start(ws, MAX_FILE_BYTES)).json).toMatchObject({ partSize: PART_SIZE_BYTES });
  });

  it("sends a large file in parts, keeping the upload ID on the server", async () => {
    const ws = await connected();
    const { json } = await start(ws, 150 * MB);
    expect(json).toEqual({ fileId: json.fileId, partSize: PART_SIZE_BYTES });
    const id = json.fileId!;
    expect(await fileRow(id)).toMatchObject({ uploadId: "up-1", size: 150 * MB });
    const path = await objectPath(ws, id);

    const part = await post(ws, { intent: "part", fileId: id, partNumber: "5" });
    const url = new URL(part.json.url!);
    expect(pathOf(url)).toBe(path);
    expect(url.searchParams.get("uploadId")).toBe("up-1");
    expect(await accepts(url.href, "PUT", { "Content-Length": String(22 * MB) })).toBe(true);

    objects.set(path, 150 * MB);
    const etags = JSON.stringify(["a", "b", "c", "d", "e"]);
    const done = await post(ws, { intent: "complete", fileId: id, etags });
    expect(done).toMatchObject({ status: 200, json: { file: { size: 150 * MB } } });
    expect(sent.map((r) => [r.method, r.path])).toEqual([
      ["POST", path],
      ["POST", path],
      ["HEAD", path],
    ]);
    expect(await bytesUsed(ws)).toBe(0);
  });

  it("aborts a cancelled multipart upload", async () => {
    const ws = await connected();
    const id = (await start(ws, 150 * MB)).json.fileId!;
    sent = [];
    expect((await post(ws, { intent: "remove", fileId: id })).status).toBe(200);
    expect(sent.map((r) => [r.method, r.url.searchParams.get("uploadId")])).toEqual([
      ["DELETE", "up-1"],
    ]);
    expect((await post(ws, { intent: "part", fileId: id, partNumber: "1" })).status).toBe(404);
  });

  it("gives the creator a clean message when the connection cannot be used", async () => {
    for (const breakIt of Object.values(BROKEN)) {
      const ws = await connected();
      await breakIt(ws);
      expect(await start(ws, 10)).toEqual({ status: 503, json: { error: BYO_UNAVAILABLE } });
      expect(await db.select().from(files).where(eq(files.tenantId, ws.tenantId))).toEqual([]);
    }
    const ws = await connected();
    refuse = () => s3Error(403, "AccessDenied");
    const refused = await start(ws, 150 * MB);
    expect(refused.status).toBe(502);
    expect(refused.json.error).toContain("did not accept the file");
    expect(refused.json.error).not.toContain("AccessDenied");
    expect(await db.select().from(files).where(eq(files.tenantId, ws.tenantId))).toEqual([]);
  });

  it("records nothing when the bucket was swapped after the upload was signed", async () => {
    const ws = await connected();
    const values = {
      id: crypto.randomUUID(),
      resourceId: ws.id,
      objectKey: "k",
      name: "a.zip",
      size: 1,
      mime: "application/zip",
      uploadId: null,
    };
    const target = { location: "byo", cfAccountId: ws.accountId, bucket: BUCKET } as const;
    for (const other of [{ bucket: "other" }, { cfAccountId: "f".repeat(32) }]) {
      expect(await reserveFile(ws.scope, db, values, { ...target, ...other })).toBeUndefined();
    }
    // Nor on trial storage, which the workspace left.
    const trial = { location: "trial", quota: MB } as const;
    expect(await reserveFile(ws.scope, db, values, trial)).toBeUndefined();
    expect(await bytesUsed(ws)).toBe(0);
    expect(await reserveFile(ws.scope, db, values, target)).toBeDefined();
  });

  it("stays inside the workspace", async () => {
    const [mine, other] = [await connected(), await connected()];
    const id = (await start(other, 150 * MB)).json.fileId!;
    sent = [];
    for (const intent of ["part", "complete", "remove"]) {
      const fields = { intent, fileId: id, partNumber: "1", etags: "[]" };
      expect((await post(mine, fields)).status).toBe(404);
    }
    expect(await fileRow(id)).toBeDefined();
    const ready = await upload(other);
    sent = [];
    expect((await download(mine, ready)).status).toBe(404);
    expect(sent).toEqual([]);
  });
});

describe("downloading from the creator's bucket", () => {
  it("302s to a presigned GET in their bucket", async () => {
    const ws = await connected();
    const id = await upload(ws);
    const res = await download(ws, id);
    expect(res.status).toBe(302);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const location = res.headers.get("Location")!;
    expect(location).not.toContain(SECRET);
    expect(pathOf(new URL(location))).toBe(await objectPath(ws, id));
    expect(await accepts(location, "GET")).toBe(true);
  });

  it("tells visitors it is unavailable, never sending them to an R2 error", async () => {
    const body = "Downloads are unavailable right now. Try again later.";
    const clean = { status: 503, location: null, cache: "private, no-store", body };
    for (const breakIt of Object.values(BROKEN)) {
      const ws = await connected();
      const id = await upload(ws);
      await breakIt(ws);
      expect(await answer(ws, id)).toEqual(clean);
    }
    // Not known to be broken yet: the key was revoked, the bucket is slow, the object is gone.
    const ws = await connected();
    const id = await upload(ws);
    refuse = () => new Response(null, { status: 403 });
    expect(await answer(ws, id)).toEqual(clean);
    refuse = () => {
      throw new Error("timed out");
    };
    expect(await answer(ws, id)).toEqual(clean);
    refuse = () => undefined;
    objects.clear();
    expect(await answer(ws, id)).toEqual(clean);
  });
});

describe("a bucket the health check found broken", () => {
  it("tells visitors downloads are unavailable, and works again once it answers", async () => {
    const ws = await connected();
    const id = await upload(ws);
    refuse = ({ method }) => (method === "GET" ? s3Error(403, "AccessDenied") : undefined);
    // Two runs in a row: one refusal may be a key changed just before.
    await checkStorageConns(env, db);
    await checkStorageConns(env, db);
    expect((await getStorageConn(ws.scope, db))?.status).toBe("broken");
    sent = [];
    const body = "Downloads are unavailable right now. Try again later.";
    expect(await answer(ws, id)).toEqual({
      status: 503,
      location: null,
      cache: "private, no-store",
      body,
    });
    // Without asking the bucket.
    expect(sent).toEqual([]);
    refuse = ({ method }) => (method === "GET" ? s3Error(404, "NoSuchKey") : undefined);
    await checkStorageConns(env, db);
    expect((await answer(ws, id)).status).toBe(302);
  });
});

describe("trial files after connecting", () => {
  it("are still downloaded from and deleted in our bucket, giving their bytes back", async () => {
    const ws = await workspace();
    const old = await upload(ws, 100);
    const key = (await fileRow(old)).objectKey;
    await connect(ws);
    const own = await upload(ws, 30);
    expect([(await fileRow(old)).location, (await fileRow(own)).location]).toEqual([
      "trial",
      "byo",
    ]);
    expect(await bytesUsed(ws)).toBe(100);

    // Also while the creator's bucket cannot be used.
    await BROKEN.marked(ws);
    sent = [];
    const location = new URL((await download(ws, old)).headers.get("Location")!);
    expect(pathOf(location)).toBe(
      `testaccount.r2.cloudflarestorage.com/zippitry-trial-local/${key}`,
    );
    await age(old, UPLOAD_GRACE_MS + 1000);
    expect((await post(ws, { intent: "remove", fileId: old })).status).toBe(200);
    expect(await env.TRIAL_BUCKET.head(key)).toBeNull();
    expect(await deletionRow(old)).toBeUndefined();
    expect(await bytesUsed(ws)).toBe(0);
    expect(sent).toEqual([]);
  });

  it("finish an upload that was running, on trial storage", async () => {
    const ws = await workspace();
    const { json } = await start(ws, 50);
    await connect(ws);
    await env.TRIAL_BUCKET.put((await fileRow(json.fileId!)).objectKey, new Uint8Array(40));
    const done = await post(ws, { intent: "complete", fileId: json.fileId! });
    expect(done).toMatchObject({ status: 200, json: { file: { size: 40 } } });
    expect(await bytesUsed(ws)).toBe(40);
    expect(sent).toEqual([]);
  });

  it("are zipped together with files in the creator's bucket, into that bucket", async () => {
    const ws = await workspace();
    const old = await upload(ws, 100);
    await connect(ws);
    const own = await upload(ws, 30, "b.zip");
    const { status, json } = await post(ws, { intent: "bundle-sources" });
    expect(status).toBe(200);
    expect(json.files?.map(({ id, url }) => [id, new URL(url).host])).toEqual([
      [old, "testaccount.r2.cloudflarestorage.com"],
      [own, `${ws.accountId}.r2.cloudflarestorage.com`],
    ]);
    const zip = { intent: "bundle-start", files: `${old},${own}`, size: "400" };
    const started = await post(ws, zip);
    expect(started.status).toBe(200);
    expect(await fileRow(started.json.fileId!)).toMatchObject({ kind: "bundle", location: "byo" });
    expect(await bytesUsed(ws)).toBe(100);
    // A change of its files removes the zip, wherever each is.
    expect((await post(ws, { intent: "remove", fileId: old })).status).toBe(200);
    expect(await deletionRow(started.json.fileId!)).toMatchObject({ location: "byo" });
  });
});

// Two ready files of `size` bytes in the creator's bucket.
async function twoFiles(size: number) {
  const ws = await connected();
  const ids = [await upload(ws), await upload(ws, 10, "b.zip")];
  for (const id of ids) await db.update(files).set({ size }).where(eq(files.id, id));
  return { ws, ids };
}

describe("the zip of large files", () => {
  it("goes up in parts above 100 MB", async () => {
    const { ws, ids } = await twoFiles(60 * MB);
    const size = String(120 * MB + 400);
    const res = await post(ws, { intent: "bundle-start", files: ids.join(","), size });
    expect(res).toMatchObject({ status: 200, json: { partSize: PART_SIZE_BYTES } });
    expect(await fileRow(res.json.fileId!)).toMatchObject({ kind: "bundle", uploadId: "up-1" });
  });

  it("is off when the files are too large together for a browser to zip", async () => {
    const { ws, ids } = await twoFiles(BUNDLE_MAX_BYTES / 2 + 1);
    expect((await post(ws, { intent: "bundle-sources" })).status).toBe(409);
    const size = String(BUNDLE_MAX_BYTES + 400);
    const res = await post(ws, { intent: "bundle-start", files: ids.join(","), size });
    expect(res.status).toBe(409);
  });
});

// `count` deletions due in the bucket, one millisecond apart, oldest first.
async function dueDeletions(ws: Workspace, count: number) {
  const paths: string[] = [];
  for (let i = 0; i < count; i++) {
    const objectKey = `zippitry/files/${i}/x.bin`;
    paths.push(`${ws.accountId}.r2.cloudflarestorage.com/${BUCKET}/${objectKey}`);
    objects.set(paths[i], 1);
    await db.insert(fileDeletions).values({
      id: `${ws.tenantId}-${i}`,
      tenantId: ws.tenantId,
      location: "byo",
      objectKey,
      size: 1,
      deleteAfter: new Date(1000 + i),
    });
  }
  return paths;
}
const waiting = ({ tenantId }: Workspace) =>
  db
    .select({ id: fileDeletions.id, attempts: fileDeletions.attempts })
    .from(fileDeletions)
    .where(eq(fileDeletions.tenantId, tenantId));

describe("deleting from the creator's bucket", () => {
  it("deletes a removed file once its PUT can no longer write it", async () => {
    const ws = await connected();
    const [young, old] = [await upload(ws), await upload(ws)];
    const [youngPath, oldPath] = [await objectPath(ws, young), await objectPath(ws, old)];
    await age(old, UPLOAD_GRACE_MS + 1000);
    await db.update(tenants).set({ trialBytesUsed: 7 }).where(eq(tenants.id, ws.tenantId));
    for (const id of [young, old]) {
      expect((await post(ws, { intent: "remove", fileId: id })).status).toBe(200);
    }
    expect([objects.has(youngPath), objects.has(oldPath)]).toEqual([true, false]);
    expect(await deletionRow(old)).toBeUndefined();
    await sweepUploads(env, db, Date.now() + UPLOAD_GRACE_MS + 1000);
    expect(objects.has(youngPath)).toBe(false);
    expect(await deletionRow(young)).toBeUndefined();
    // Not trial bytes, so none are given back.
    expect(await bytesUsed(ws)).toBe(7);
  });

  it("deletes the files of a deleted resource from the bucket each is in", async () => {
    const ws = await workspace();
    const old = await upload(ws, 100);
    const key = (await fileRow(old)).objectKey;
    await connect(ws);
    const own = await upload(ws);
    const path = await objectPath(ws, own);
    for (const id of [old, own]) await age(id, UPLOAD_GRACE_MS + 1000);
    const body = new FormData();
    body.append("intent", "delete");
    const res = await exports.default.fetch(`${APP}/resources/${ws.id}`, {
      method: "POST",
      redirect: "manual",
      headers: { Cookie: ws.cookie, Origin: APP },
      body,
    });
    expect(res.status).toBe(302);
    expect(objects.has(path)).toBe(false);
    expect(await env.TRIAL_BUCKET.head(key)).toBeNull();
    expect(await bytesUsed(ws)).toBe(0);
  });

  it("puts off a bucket that fails, without holding up others, and gives up in the end", async () => {
    const [bad, good] = [await connected(), await connected()];
    const [badId, goodId] = [await upload(bad), await upload(good)];
    const goodPath = await objectPath(good, goodId);
    for (const [ws, id] of [
      [bad, badId],
      [good, goodId],
    ] as const) {
      expect((await post(ws, { intent: "remove", fileId: id })).status).toBe(200);
    }
    refuse = ({ url }) =>
      url.host.startsWith(bad.accountId) ? s3Error(403, "AccessDenied") : undefined;
    let now = Date.now() + UPLOAD_GRACE_MS + 1000;
    // A creator's bucket that fails does not fail the cron.
    await sweepUploads(env, db, now);
    expect(objects.has(goodPath)).toBe(false);
    expect(await deletionRow(badId)).toMatchObject({
      attempts: 1,
      deleteAfter: new Date(now + 60 * 60 * 1000),
    });
    // Not due again yet.
    await sweepUploads(env, db, now + 1000);
    expect(await deletionRow(badId)).toMatchObject({ attempts: 1 });
    for (let tries = 2; tries < BYO_DELETE_TRIES; tries++) {
      now += 8 * DAY_MS;
      await sweepUploads(env, db, now);
      expect(await deletionRow(badId)).toMatchObject({ attempts: tries });
    }
    await sweepUploads(env, db, now + 8 * DAY_MS);
    expect(await deletionRow(badId)).toBeUndefined();
  });

  it("puts off only the object that is refused, and gets to the rest", async () => {
    const ws = await connected();
    const paths = await dueDeletions(ws, DELETION_BATCH_SIZE + 5);
    const locked = { id: `${ws.tenantId}-0`, attempts: 1 };
    refuse = ({ path }) => (path === paths[0] ? s3Error(403, "ObjectLocked") : undefined);
    let now = Date.now();
    await sweepUploads(env, db, now);
    // The first batch, but for the locked one; the rest was not tried, so it has no attempt.
    expect(sent).toHaveLength(DELETION_BATCH_SIZE);
    const left = await waiting(ws);
    expect(left).toHaveLength(6);
    expect(left).toContainEqual(locked);
    expect(left.filter(({ attempts }) => attempts === 0)).toHaveLength(5);
    await sweepUploads(env, db, now);
    expect(await waiting(ws)).toEqual([locked]);
    expect([...objects.keys()]).toEqual([paths[0]]);
    // It alone is given up in the end.
    for (let tries = 2; tries <= BYO_DELETE_TRIES; tries++) {
      now += 8 * DAY_MS;
      await sweepUploads(env, db, now);
    }
    expect(await waiting(ws)).toEqual([]);
    expect([...objects.keys()]).toEqual([paths[0]]);
  });

  it("stops at once when the bucket does not answer", async () => {
    const ws = await connected();
    const paths = await dueDeletions(ws, 12);
    refuse = ({ path }) => {
      if (path !== paths[5]) return undefined;
      throw new Error("timed out");
    };
    await sweepUploads(env, db);
    // Two groups of five; the last two were not tried.
    expect(sent).toHaveLength(10);
    expect((await waiting(ws)).filter((row) => row.attempts === 0)).toHaveLength(2);
    expect(await waiting(ws)).toContainEqual({ id: `${ws.tenantId}-5`, attempts: 1 });

    // Nothing worked: everything due waits, after one group.
    const down = await connected();
    await dueDeletions(down, DELETION_BATCH_SIZE + 5);
    refuse = ({ url }) => {
      if (!url.host.startsWith(down.accountId)) return undefined;
      sentToDown++;
      throw new Error("timed out");
    };
    let sentToDown = 0;
    await sweepUploads(env, db);
    expect(sentToDown).toBe(5);
    const all = await waiting(down);
    expect(all).toHaveLength(DELETION_BATCH_SIZE + 5);
    expect(all.every((row) => row.attempts === 1)).toBe(true);
  });

  it("leaves an upload in parts a day before it counts as abandoned", async () => {
    const ws = await connected();
    const large = (await start(ws, 150 * MB)).json.fileId!;
    const small = (await start(ws, 10)).json.fileId!;
    const now = Date.now();
    await sweepUploads(env, db, now + 2 * UPLOAD_GRACE_MS);
    expect(await fileRow(small)).toBeUndefined();
    expect(await fileRow(large)).toBeDefined();
    const later = now + MULTIPART_GRACE_MS + 1000;
    await sweepUploads(env, db, later);
    expect(await fileRow(large)).toBeUndefined();
    sent = [];
    await sweepUploads(env, db, later);
    // Its object, had it been joined, and its parts.
    expect(sent.map((r) => [r.method, r.url.searchParams.get("uploadId")])).toEqual([
      ["DELETE", null],
      ["DELETE", "up-1"],
    ]);
    expect(await deletionRow(large)).toBeUndefined();
  });
});

// Workers Free gives an invocation 50 D1 queries and 50 subrequests (#133): these count what one
// spends, a batch as one query, and check it keeps 10 of each in hand.
const FREE_MARGIN = 40;
async function spent(run: () => Promise<unknown>) {
  const prepare = vi.spyOn(env.DB, "prepare");
  const batch = vi.spyOn(env.DB, "batch");
  const sendResult = { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
  const sendBatch = vi.spyOn(env.JOBS, "sendBatch").mockResolvedValue(sendResult);
  sent = [];
  let queries, subrequests;
  try {
    await run();
  } finally {
    const batched = batch.mock.calls.reduce((sum, [statements]) => sum + statements.length, 0);
    queries = prepare.mock.calls.length - batched + batch.mock.calls.length;
    subrequests = sent.length + sendBatch.mock.calls.length;
    prepare.mockRestore();
    batch.mockRestore();
    sendBatch.mockRestore();
  }
  expect(queries).toBeLessThanOrEqual(FREE_MARGIN);
  expect(subrequests).toBeLessThanOrEqual(FREE_MARGIN);
  return { queries, subrequests };
}

// The hour's sweep at `hour` UTC today.
function sweepAt(hour: number) {
  const at = new Date();
  at.setUTCHours(hour, 0, 0, 0);
  const controller = createScheduledController({ scheduledTime: at.getTime(), cron: "0 * * * *" });
  return () => worker.scheduled(controller, env);
}

// `count` deletions due in our bucket.
async function dueTrialDeletions(ws: Workspace, count: number) {
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `${ws.tenantId}-t${i}`,
    tenantId: ws.tenantId,
    objectKey: `tenants/${ws.tenantId}/files/t${i}/x.bin`,
    size: 1,
    deleteAfter: new Date(1000 + i),
  }));
  // D1 binds at most 100 values a query.
  for (let i = 0; i < rows.length; i += 10) {
    await db.insert(fileDeletions).values(rows.slice(i, i + 10));
  }
}

// Deletions of uploads in parts, whose parts are aborted too.
const inParts = ({ tenantId }: Workspace) =>
  db.update(fileDeletions).set({ uploadId: "up-1" }).where(eq(fileDeletions.tenantId, tenantId));

describe("budgets on Workers Free", () => {
  it("the hourly sweep does at most 38 D1 queries with every queue behind", async () => {
    // Only this test's deletions are due.
    await db.delete(fileDeletions);
    const ws = await workspace();
    await dueTrialDeletions(ws, (CRON_BATCHES + 1) * DELETION_BATCH_SIZE);
    const createdAt = new Date(0);
    for (let i = 0; i < (CRON_BATCHES + 1) * DELETION_BATCH_SIZE; i++) {
      await db.insert(files).values({
        tenantId: ws.tenantId,
        resourceId: ws.id,
        objectKey: `tenants/${ws.tenantId}/files/s${i}/x.bin`,
        name: "x.bin",
        size: 1,
        mime: "text/plain",
        createdAt,
      });
    }
    const [user] = await db.insert(users).values({ name: "Gone" }).returning();
    await env.DB.prepare(
      `with recursive n(i) as (select 1 union all select i + 1 from n where i < ?)
       insert into sessions (id, user_id, expires_at) select 'stale-' || i, ?, 0 from n`,
    )
      .bind(SWEEP_BATCHES * SWEEP_BATCH_SIZE + 1, user.id)
      .run();
    // A workspace with trial files to move, queued in the 03:00 run.
    const moving = await workspace();
    await upload(moving);
    await connect(moving);
    // Buckets that each delete one object and refuse another: the most queries a bucket takes.
    const buckets = [];
    for (let i = 0; i <= CRON_BYO_TENANTS; i++) {
      const bucket = await connected();
      buckets.push({ ws: bucket, paths: await dueDeletions(bucket, 2) });
      await inParts(bucket);
    }
    const locked = new Set(buckets.map(({ paths }) => paths[0]));
    refuse = ({ path }) => (locked.has(path) ? s3Error(403, "ObjectLocked") : undefined);

    const { queries, subrequests } = await spent(sweepAt(CRON_MIGRATIONS_HOUR));
    // Sessions 3 and the check for more, our deletions 10, the buckets 1 + 4 × 4, stale uploads 5,
    // unused images 1, moves 1.
    expect(queries).toBe(SWEEP_BATCHES + 1 + 3 * CRON_BATCHES + 1 + 4 * CRON_BYO_TENANTS + 2);
    // Two DELETEs and one abort a bucket, and the moves' sendBatch.
    expect(subrequests).toBe(3 * CRON_BYO_TENANTS + 1);
    expect(await waiting(buckets[CRON_BYO_TENANTS].ws)).toHaveLength(2);
    // The rest waits for the next run.
    const stale = await db.select().from(sessions).where(like(sessions.id, "stale-%"));
    expect(stale).toHaveLength(1);
  });

  it("a sweep shares its subrequests between the buckets, a row from each in turn", async () => {
    await db.delete(fileDeletions);
    const [full, plain, small] = [await connected(), await connected(), await connected()];
    await dueDeletions(full, DELETION_BATCH_SIZE + 5);
    await inParts(full);
    await dueDeletions(plain, DELETION_BATCH_SIZE);
    await dueDeletions(small, 1);
    const { subrequests } = await spent(sweepAt(CRON_MIGRATIONS_HOUR + 1));
    expect(subrequests).toBe(CRON_BYO_SUBREQUESTS);
    // full: 12 objects and their aborts; plain: 11; small: its one.
    expect(await waiting(full)).toHaveLength(DELETION_BATCH_SIZE + 5 - 12);
    expect(await waiting(plain)).toHaveLength(DELETION_BATCH_SIZE - 11);
    expect(await waiting(small)).toEqual([]);
    expect(said.some((line) => line.includes("creators' buckets"))).toBe(true);
  });

  it("a sweep that gets to everything due does not say it is behind", async () => {
    await db.delete(fileDeletions);
    for (let i = 0; i < CRON_BYO_TENANTS; i++) await dueDeletions(await connected(), 1);
    await spent(sweepAt(CRON_MIGRATIONS_HOUR + 1));
    expect(sent).toHaveLength(CRON_BYO_TENANTS);
    expect(said.some((line) => line.includes("sweep is behind"))).toBe(false);
  });

  it("puts off only the objects a bucket was asked for when it refuses them all", async () => {
    await db.delete(fileDeletions);
    const [other, locked] = [await connected(), await connected()];
    await dueDeletions(other, DELETION_BATCH_SIZE);
    await inParts(other);
    await dueDeletions(locked, DELETION_BATCH_SIZE);
    refuse = ({ url }) =>
      url.host.startsWith(locked.accountId) ? s3Error(403, "ObjectLocked") : undefined;
    await spent(sweepAt(CRON_MIGRATIONS_HOUR + 1));
    // 36 shared: 12 objects of each, those of `other` with their aborts.
    const rows = await waiting(locked);
    expect(rows).toHaveLength(DELETION_BATCH_SIZE);
    expect(rows.filter(({ attempts }) => attempts === 1)).toHaveLength(12);
    expect(rows.filter(({ attempts }) => attempts === 0)).toHaveLength(DELETION_BATCH_SIZE - 12);
  });

  it("removing a file does too, with every queue of the workspace behind", async () => {
    const ws = await connected();
    await dueTrialDeletions(ws, (REQUEST_BATCHES + 1) * DELETION_BATCH_SIZE);
    await dueDeletions(ws, DELETION_BATCH_SIZE);
    await inParts(ws);
    // An upload in parts, aborted on removal.
    const { json } = await start(ws, 150 * MB);
    let status = 0;
    const { queries, subrequests } = await spent(async () => {
      ({ status } = await post(ws, { intent: "remove", fileId: json.fileId! }));
    });
    expect(status).toBe(200);
    // The abort, then a DELETE and an abort for each object of the bucket's batch it takes.
    expect(subrequests).toBe(1 + REQUEST_BYO_SUBREQUESTS);
    // The session, resource, file, connection and removal; two batches of ours, one of the bucket's.
    expect(queries).toBe(5 + 2 * REQUEST_BATCHES + 3);
  });

  it("deleting a resource does too", async () => {
    const ws = await connected();
    await dueTrialDeletions(ws, (REQUEST_BATCHES + 1) * DELETION_BATCH_SIZE);
    await dueDeletions(ws, DELETION_BATCH_SIZE);
    await inParts(ws);
    const body = new FormData();
    body.append("intent", "delete");
    let status = 0;
    const { queries, subrequests } = await spent(async () => {
      const init = { method: "POST", headers: { Cookie: ws.cookie, Origin: APP }, body };
      ({ status } = await exports.default.fetch(`${APP}/resources/${ws.id}`, {
        ...init,
        redirect: "manual",
      }));
    });
    expect(status).toBe(302);
    expect(subrequests).toBe(REQUEST_BYO_SUBREQUESTS);
    // The session, resource and deletion; two batches of ours, one of the bucket's.
    expect(queries).toBe(3 + 2 * REQUEST_BATCHES + 3);
  });

  it("starting an upload does too, also when it drops a zip to make room", async () => {
    const ws = await workspace();
    const parts = [await upload(ws, 100, "a.txt"), await upload(ws, 200, "b.txt")];
    const bundle = { intent: "bundle-start", files: parts.join(","), size: "400" };
    expect((await post(ws, bundle)).status).toBe(200);
    const isZip = and(eq(files.resourceId, ws.id), eq(files.kind, "bundle"));
    const [zip] = await db.select().from(files).where(isZip);
    await env.TRIAL_BUCKET.put(zip.objectKey, new Uint8Array(400));
    expect((await post(ws, { intent: "complete", fileId: zip.id })).status).toBe(200);
    await age(zip.id, UPLOAD_GRACE_MS + 1000);
    // Two batches of ours due, the second not full, which free 49 bytes; then the zip is in the way.
    await dueTrialDeletions(ws, 2 * DELETION_BATCH_SIZE - 1);
    const full = TRIAL_QUOTA_BYTES + 2 * DELETION_BATCH_SIZE - 1;
    await db.update(tenants).set({ trialBytesUsed: full }).where(eq(tenants.id, ws.tenantId));
    let status = 0;
    const { queries, subrequests } = await spent(async () => {
      ({ status } = await start(ws, 400, "c.txt"));
    });
    expect(status).toBe(200);
    expect(await db.select().from(files).where(isZip)).toEqual([]);
    expect(subrequests).toBe(0);
    // Stale uploads 1, our deletions 4 before the zip went and 2 after (at most 4), and its own 7
    // (session, resource, two reservations, dropping the zip).
    expect(queries).toBe(14);
  });
});
