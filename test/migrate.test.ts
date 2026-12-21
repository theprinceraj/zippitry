// Moving trial files to the creator's bucket after connecting (SPEC §6.4).
import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  getQueueResult,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import worker from "../workers/app";

import { getDb } from "~/server/db/client";
import { uuidv7 } from "~/server/db/ids";
import { fileDeletions, files, storageConns, tenants, users } from "~/server/db/schema";
import {
  CRON_MIGRATIONS_HOUR,
  type Job,
  type JobsEnv,
  migrateTrialFiles,
  MOVE_BATCH,
  MOVED_GRACE_MS,
  queueMigration,
  queueMigrations,
} from "~/server/migrate";
import { queueFileDeletion } from "~/server/repo/files";
import { createResource } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { getStorageConn } from "~/server/repo/storage-conns";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";
import { saveConnection } from "~/server/storage";
import { STORAGE_CHECK_CRON } from "~/server/storage-health";
import { UPLOAD_GRACE_MS } from "~/server/uploads";

const db = getDb(env.DB);
const KEY_ID = "c".repeat(32);
const SECRET = "d".repeat(64);
const BUCKET = "my-bucket";

async function workspace() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `m-${user.id.slice(-12)}`;
  const tenant = await createTenant(
    { db, kv: env.KV },
    { ownerUserId: user.id, handle, displayName: "C" },
  );
  const cookie = (await startSession(db, user.id)).split(";")[0];
  const scope = tenantScope(tenant.id);
  const resource = await createResource(scope, db, { title: "Guide" });
  return {
    tenantId: tenant.id,
    scope,
    cookie,
    resourceId: resource.id,
    accountId: tenant.id.replaceAll("-", ""),
  };
}
type Workspace = Awaited<ReturnType<typeof workspace>>;

async function connect({ scope, accountId }: Workspace) {
  const keys = { accountId, bucket: BUCKET, accessKeyId: KEY_ID, secretAccessKey: SECRET };
  expect(await saveConnection(env, scope, db, keys, await getStorageConn(scope, db))).toBe(true);
}

// A confirmed trial file with its object in our bucket, counted in the quota.
async function trialFile(
  ws: Workspace,
  size: number,
  name = "a.zip",
  status: "ready" | "uploading" = "ready",
) {
  const id = uuidv7();
  const objectKey = `tenants/${ws.tenantId}/files/${id}/${name}`;
  await db.insert(files).values({
    id,
    tenantId: ws.tenantId,
    resourceId: ws.resourceId,
    location: "trial",
    objectKey,
    name,
    size,
    mime: "application/zip",
    status,
  });
  await db
    .update(tenants)
    .set({ trialBytesUsed: (await bytesUsed(ws)) + size })
    .where(eq(tenants.id, ws.tenantId));
  if (status === "ready") await env.TRIAL_BUCKET.put(objectKey, new Uint8Array(size).fill(7));
  return { id, objectKey, name };
}

const fileRow = async (id: string) => (await db.select().from(files).where(eq(files.id, id)))[0];
const bytesUsed = async ({ tenantId }: Workspace) =>
  (await db.select().from(tenants).where(eq(tenants.id, tenantId)))[0].trialBytesUsed;
const deletionsOf = ({ tenantId }: Workspace) =>
  db.select().from(fileDeletions).where(eq(fileDeletions.tenantId, tenantId));
const theirPath = (ws: Workspace, id: string, name = "a.zip") =>
  `${ws.accountId}.r2.cloudflarestorage.com/${BUCKET}/zippitry/files/${id}/${name}`;

// The creators' buckets behind R2's S3 API, as in creator-bucket.test.ts, with PUT.
const objects = new Map<string, number>();
type Sent = { method: string; path: string };
let sent: Sent[] = [];
let refuse: (call: Sent) => Promise<Response | undefined> | Response | undefined = () => undefined;
let said: string[] = [];
beforeEach(() => {
  said = [];
  objects.clear();
  sent = [];
  refuse = () => undefined;
  vi.spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    said.push(JSON.stringify(line));
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const call = { method: request.method, path: `${url.host}${decodeURIComponent(url.pathname)}` };
    if (!url.host.endsWith(".r2.cloudflarestorage.com")) throw new Error(`unexpected ${url.host}`);
    if (!url.searchParams.get("X-Amz-Credential")?.includes(`${KEY_ID}/`)) {
      if (!request.headers.get("Authorization")?.includes(`${KEY_ID}/`)) {
        throw new Error("not signed with the creator's key");
      }
    }
    sent.push(call);
    const refused = await refuse(call);
    if (refused) return refused;
    if (call.method === "PUT") {
      objects.set(call.path, (await request.arrayBuffer()).byteLength);
      return new Response(null, { status: 200 });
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
  if (said.some((text) => text.includes(SECRET))) throw new Error("the secret got out");
  if (said.some((text) => text.includes("X-Amz-Signature")))
    throw new Error("a signed URL was logged");
});

// A JOBS queue that records what is sent.
function jobsEnv() {
  const queued: { body: Job; delaySeconds?: number }[] = [];
  const answer = { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
  const JOBS: NonNullable<JobsEnv["JOBS"]> = {
    send: async (body, options) => {
      queued.push({ body, delaySeconds: options?.delaySeconds });
      return answer;
    },
    sendBatch: async (messages) => {
      for (const m of messages) queued.push({ body: m.body });
      return answer;
    },
  };
  return { env: { ...env, JOBS } satisfies JobsEnv, queued };
}

// Runs the queued messages, and those they queue, as the queue would, a delayed one that much
// later. Returns how many ran; fails if the run does not end.
async function drain(jobs: JobsEnv, queued: { body: Job; delaySeconds?: number }[], ws: Workspace) {
  let now = Date.now();
  let ran = 0;
  while (queued.length > 0) {
    const next = queued.shift()!;
    expect(next.body.tenantId).toBe(ws.tenantId);
    now += (next.delaySeconds ?? 0) * 1000;
    await migrateTrialFiles(jobs, ws.scope, db, next.body, now);
    if (++ran > 20) throw new Error("the run does not end");
  }
  return ran;
}

// A cron run at `hour` UTC today.
function runCron(cron: string, hour = CRON_MIGRATIONS_HOUR) {
  const at = new Date();
  at.setUTCHours(hour, 0, 0, 0);
  return worker.scheduled(createScheduledController({ scheduledTime: at.getTime(), cron }), env);
}

// One message through the Worker's queue handler.
async function deliver(body: unknown) {
  const batch = createMessageBatch("zippitry-jobs-local", [
    { id: "m1", timestamp: new Date(), attempts: 1, body },
  ]);
  const ctx = createExecutionContext();
  await worker.queue(batch, env);
  return getQueueResult(batch, ctx);
}

describe("moving trial files", () => {
  it("copies each file, switches it, then deletes our copy and frees its bytes", async () => {
    const ws = await workspace();
    const a = await trialFile(ws, 10);
    const b = await trialFile(ws, 20, "b.pdf");
    await connect(ws);
    const { env: jobs, queued } = jobsEnv();
    const now = Date.now();
    await migrateTrialFiles(jobs, ws.scope, db, {}, now);

    expect(await fileRow(a.id)).toMatchObject({
      location: "byo",
      objectKey: `zippitry/files/${a.id}/a.zip`,
      status: "ready",
      size: 10,
    });
    expect(await fileRow(b.id)).toMatchObject({
      location: "byo",
      objectKey: `zippitry/files/${b.id}/b.pdf`,
    });
    expect(objects.get(theirPath(ws, a.id))).toBe(10);
    expect(objects.get(theirPath(ws, b.id, "b.pdf"))).toBe(20);
    // Our copies wait an hour for URLs signed before the switch, then go with the next message.
    expect(await env.TRIAL_BUCKET.head(a.objectKey)).not.toBeNull();
    expect(await bytesUsed(ws)).toBe(30);
    expect(queued).toEqual([
      {
        body: { kind: "migrate-trial", tenantId: ws.tenantId },
        delaySeconds: MOVED_GRACE_MS / 1000,
      },
    ]);

    queued.length = 0;
    await migrateTrialFiles(jobs, ws.scope, db, {}, now + MOVED_GRACE_MS);
    expect(await env.TRIAL_BUCKET.head(a.objectKey)).toBeNull();
    expect(await env.TRIAL_BUCKET.head(b.objectKey)).toBeNull();
    expect(await bytesUsed(ws)).toBe(0);
    expect(await deletionsOf(ws)).toEqual([]);
    expect(queued).toEqual([]);
  });

  it("moves uploaded images like any other file", async () => {
    const ws = await workspace();
    const img = await trialFile(ws, 10, "a.png");
    await db.update(files).set({ kind: "media", mime: "image/png" }).where(eq(files.id, img.id));
    await connect(ws);
    await migrateTrialFiles(jobsEnv().env, ws.scope, db, {}, Date.now());
    expect(await fileRow(img.id)).toMatchObject({
      kind: "media",
      location: "byo",
      objectKey: `zippitry/files/${img.id}/a.png`,
    });
    expect(objects.get(theirPath(ws, img.id, "a.png"))).toBe(10);
  });

  it("keeps what moved when a file fails mid-way, and the retried message moves the rest", async () => {
    const ws = await workspace();
    const a = await trialFile(ws, 10);
    const b = await trialFile(ws, 20, "b.pdf");
    await connect(ws);
    refuse = (call) =>
      call.method === "PUT" && call.path === theirPath(ws, b.id, "b.pdf")
        ? new Response("<Error><Code>InternalError</Code></Error>", { status: 500 })
        : undefined;

    const failed = await deliver({ kind: "migrate-trial", tenantId: ws.tenantId });
    expect(failed.retryMessages).toEqual([{ msgId: "m1" }]);
    expect(failed.explicitAcks).toEqual([]);
    expect(await fileRow(a.id)).toMatchObject({ location: "byo" });
    expect(await fileRow(b.id)).toMatchObject({ location: "trial", objectKey: b.objectKey });
    expect(await env.TRIAL_BUCKET.head(b.objectKey)).not.toBeNull();
    expect(said.some((line) => line.includes("job failed, tried again later"))).toBe(true);

    refuse = () => undefined;
    const retried = await deliver({ kind: "migrate-trial", tenantId: ws.tenantId });
    expect(retried.explicitAcks).toEqual(["m1"]);
    expect(await fileRow(b.id)).toMatchObject({
      location: "byo",
      objectKey: `zippitry/files/${b.id}/b.pdf`,
    });
    // a was not copied again.
    expect(sent.filter((call) => call.path === theirPath(ws, a.id))).toHaveLength(1);
    // One pending deletion per moved file, so its bytes are released once.
    const pending = await deletionsOf(ws);
    expect(new Set(pending.map((row) => row.objectKey))).toEqual(
      new Set([a.objectKey, b.objectKey]),
    );
    expect(pending).toHaveLength(2);
    await migrateTrialFiles(jobsEnv().env, ws.scope, db, {}, Date.now() + MOVED_GRACE_MS);
    expect(await bytesUsed(ws)).toBe(0);
  });

  it("moves each file once when two messages run at once or one comes again", async () => {
    const ws = await workspace();
    const a = await trialFile(ws, 10);
    const b = await trialFile(ws, 20, "b.pdf");
    // An upload in progress keeps its reservation and moves later.
    await trialFile(ws, 5, "c.zip", "uploading");
    await connect(ws);
    const { env: jobs } = jobsEnv();
    const now = Date.now();
    await Promise.all([
      migrateTrialFiles(jobs, ws.scope, db, {}, now),
      migrateTrialFiles(jobs, ws.scope, db, {}, now),
    ]);
    await migrateTrialFiles(jobs, ws.scope, db, {}, now);
    expect(await fileRow(a.id)).toMatchObject({ location: "byo" });
    expect(await fileRow(b.id)).toMatchObject({ location: "byo" });
    expect(objects.get(theirPath(ws, a.id))).toBe(10);
    expect(await deletionsOf(ws)).toHaveLength(2);
    await migrateTrialFiles(jobs, ws.scope, db, {}, now + MOVED_GRACE_MS);
    await migrateTrialFiles(jobs, ws.scope, db, {}, now + MOVED_GRACE_MS);
    expect(await bytesUsed(ws)).toBe(5);
  });

  it("drops the copy of a file removed while it was copied", async () => {
    const ws = await workspace();
    const a = await trialFile(ws, 10);
    await connect(ws);
    refuse = async (call) => {
      if (call.method === "PUT") await queueFileDeletion(ws.scope, db, a.id, UPLOAD_GRACE_MS);
      return undefined;
    };
    await migrateTrialFiles(jobsEnv().env, ws.scope, db);
    expect(await fileRow(a.id)).toBeUndefined();
    expect(objects.has(theirPath(ws, a.id))).toBe(false);
    expect(sent.map((call) => call.method)).toEqual(["PUT", "DELETE"]);
    // Only the removal's own deletion, from our bucket.
    const pending = await deletionsOf(ws);
    expect(pending).toMatchObject([
      { id: a.id, location: "trial", objectKey: a.objectKey, size: 10 },
    ]);
  });

  it("passes over a file whose object is missing for good, and the run ends", async () => {
    const ws = await workspace();
    const ids: string[] = [];
    for (let i = 0; i < MOVE_BATCH + 1; i++) ids.push((await trialFile(ws, 1)).id);
    await env.TRIAL_BUCKET.delete((await fileRow(ids[0])).objectKey);
    await connect(ws);
    const { env: jobs, queued } = jobsEnv();
    await migrateTrialFiles(jobs, ws.scope, db);
    const lost = await fileRow(ids[0]);
    expect(lost.location).toBe("trial");
    expect(lost.missingAt).toBeInstanceOf(Date);
    expect(said.some((line) => line.includes("a trial file's object is missing"))).toBe(true);
    expect(queued).toEqual([
      {
        body: {
          kind: "migrate-trial",
          tenantId: ws.tenantId,
          after: ids[MOVE_BATCH - 1],
          moved: true,
        },
        delaySeconds: undefined,
      },
    ]);
    const messages = await drain(jobs, queued, ws);
    for (const id of ids.slice(1)) expect(await fileRow(id)).toMatchObject({ location: "byo" });
    // The next, the delayed one that deletes our copies, and nothing after.
    expect(messages).toBe(2);
    expect(await bytesUsed(ws)).toBe(1);
    // The cron and later messages do not pick it again.
    await migrateTrialFiles(jobs, ws.scope, db);
    expect(queued).toEqual([]);
    const cron = jobsEnv();
    await queueMigrations(cron.env, db);
    expect(cron.queued.map((m) => m.body.tenantId)).not.toContain(ws.tenantId);
  });

  it("deletes our copies within the hour when the files fill whole batches", async () => {
    const ws = await workspace();
    for (let i = 0; i < MOVE_BATCH; i++) await trialFile(ws, 1);
    await connect(ws);
    const { env: jobs, queued } = jobsEnv();
    await migrateTrialFiles(jobs, ws.scope, db);
    // The second finds no file left, and still queues the delayed message for the copies.
    expect(await drain(jobs, queued, ws)).toBe(2);
    expect(await bytesUsed(ws)).toBe(0);
    expect(await deletionsOf(ws)).toEqual([]);
  });

  it("waits while the bucket is not connected or not working", async () => {
    const ws = await workspace();
    const a = await trialFile(ws, 10);
    const { env: jobs, queued } = jobsEnv();
    await migrateTrialFiles(jobs, ws.scope, db);
    await connect(ws);
    await db
      .update(storageConns)
      .set({ status: "broken" })
      .where(eq(storageConns.tenantId, ws.tenantId));
    await migrateTrialFiles(jobs, ws.scope, db);
    expect(await fileRow(a.id)).toMatchObject({ location: "trial" });
    expect(sent).toEqual([]);
    expect(queued).toEqual([]);
  });

  it("moves only the workspace's own files", async () => {
    const ws = await workspace();
    const other = await workspace();
    await trialFile(ws, 10);
    const theirs = await trialFile(other, 10);
    await connect(ws);
    await connect(other);
    await migrateTrialFiles(jobsEnv().env, ws.scope, db);
    expect(await fileRow(theirs.id)).toMatchObject({ location: "trial" });
    expect(await bytesUsed(other)).toBe(10);
  });

  it("spends at most 14 D1 queries and 17 subrequests a message, within Workers Free's 50", async () => {
    const ws = await workspace();
    for (let i = 0; i <= MOVE_BATCH; i++) await trialFile(ws, 10, `${i}.zip`);
    // A batch of our copies due too.
    for (let i = 0; i < 25; i++) {
      await db.insert(fileDeletions).values({
        id: `${ws.tenantId}-${i}`,
        tenantId: ws.tenantId,
        objectKey: `tenants/${ws.tenantId}/files/old-${i}/a.zip`,
        size: 0,
        deleteAfter: new Date(0),
      });
    }
    await connect(ws);
    const answer = { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
    const send = vi.spyOn(env.JOBS, "send").mockResolvedValue(answer);
    const prepare = vi.spyOn(env.DB, "prepare");
    const batch = vi.spyOn(env.DB, "batch");
    expect((await deliver({ kind: "migrate-trial", tenantId: ws.tenantId })).explicitAcks).toEqual([
      "m1",
    ]);
    const batched = batch.mock.calls.reduce((sum, [statements]) => sum + statements.length, 0);
    const queries = prepare.mock.calls.length - batched + batch.mock.calls.length;
    expect(queries).toBeLessThanOrEqual(14);
    expect(sent.length + send.mock.calls.length).toBeLessThanOrEqual(17);
    // It moved a full batch and queued the next for the rest.
    expect(sent.filter((call) => call.method === "PUT")).toHaveLength(MOVE_BATCH);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("drops a message that is not a job", async () => {
    expect((await deliver({ kind: "other" })).explicitAcks).toEqual(["m1"]);
    expect(said.some((line) => line.includes("not a job"))).toBe(true);
  });
});

describe("queueing moves", () => {
  it("the daily cron queues workspaces in their own working bucket with trial files left", async () => {
    const waiting = await workspace();
    await trialFile(waiting, 10);
    await connect(waiting);
    const broken = await workspace();
    await trialFile(broken, 10);
    await connect(broken);
    await db
      .update(storageConns)
      .set({ status: "broken" })
      .where(eq(storageConns.tenantId, broken.tenantId));
    const onTrial = await workspace();
    await trialFile(onTrial, 10);
    const { env: jobs, queued } = jobsEnv();
    await queueMigrations(jobs, db);
    const ids = queued.map((m) => m.body.tenantId);
    expect(ids).toContain(waiting.tenantId);
    expect(ids).not.toContain(broken.tenantId);
    expect(ids).not.toContain(onTrial.tenantId);
  });

  it("does nothing, and says so once, without the JOBS binding", async () => {
    await queueMigration({}, "t");
    await queueMigrations({}, db);
    expect(said.filter((line) => line.includes("JOBS queue is not bound")).length).toBe(1);
  });

  it("is queued by the sweep's run at 03:00 UTC only, not by the storage check's", async () => {
    const ws = await workspace();
    await trialFile(ws, 1);
    await connect(ws);
    const batches: unknown[] = [];
    vi.spyOn(env.JOBS, "sendBatch").mockImplementation(async (messages) => {
      for (const m of messages) batches.push(m.body);
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
    });
    // The storage check runs at 03:30, in the same hour.
    await runCron(STORAGE_CHECK_CRON).catch(() => {});
    // Each message costs queue operations, of which Free has 10,000 a day.
    for (const hour of [0, CRON_MIGRATIONS_HOUR - 1, CRON_MIGRATIONS_HOUR + 1, 23]) {
      await runCron("0 * * * *", hour).catch(() => {});
    }
    expect(batches).toEqual([]);
    await runCron("0 * * * *").catch(() => {});
    expect(batches).toContainEqual({ kind: "migrate-trial", tenantId: ws.tenantId });
  });

  it("the cron queues the workspace waiting longest first", async () => {
    const later = await workspace();
    const first = await workspace();
    await trialFile(first, 1);
    await trialFile(later, 1);
    await connect(first);
    await connect(later);
    const { env: jobs, queued } = jobsEnv();
    await queueMigrations(jobs, db);
    const ids = queued.map((m) => m.body.tenantId);
    expect(ids.indexOf(first.tenantId)).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf(first.tenantId)).toBeLessThan(ids.indexOf(later.tenantId));
  });

  it("the storage page shows what is left to move, and what cannot move", async () => {
    const ws = await workspace();
    await trialFile(ws, 2048);
    await trialFile(ws, 100, "c.zip", "uploading");
    // A "Download all" zip moves too, but is not one of the creator's files.
    const zip = await trialFile(ws, 3000, "guide.zip");
    await db.update(files).set({ kind: "bundle" }).where(eq(files.id, zip.id));
    const lost = await trialFile(ws, 10, "lost.pdf");
    await env.TRIAL_BUCKET.delete(lost.objectKey);
    await connect(ws);
    const page = async () =>
      (
        await exports.default.fetch("http://app.localhost/storage", {
          headers: { Cookie: ws.cookie },
        })
      ).text();
    expect(await page()).toContain("Moving 3 files (2.1 KB) from here to your bucket.");
    await migrateTrialFiles(jobsEnv().env, ws.scope, db);
    expect(await fileRow(zip.id)).toMatchObject({ location: "byo" });
    const text = await page();
    // The upload in progress moves once confirmed.
    expect(text).toContain("Moving 1 file (100 B) from here to your bucket.");
    expect(text).toContain("1 file could not be moved, because its copy here is missing.");
  });

  it("the storage page says when everything has moved", async () => {
    const ws = await workspace();
    await trialFile(ws, 2048);
    await connect(ws);
    await migrateTrialFiles(jobsEnv().env, ws.scope, db);
    const html = await (
      await exports.default.fetch("http://app.localhost/storage", {
        headers: { Cookie: ws.cookie },
      })
    ).text();
    expect(html).toContain(
      "Your files are in your bucket. The space they used here is freed within an hour.",
    );
  });
});
