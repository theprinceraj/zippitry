import { AwsClient } from "aws4fetch";
import { createScheduledController } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

import { getDb } from "~/server/db/client";
import { fileDeletions, files, tenants, users } from "~/server/db/schema";
import { createResource } from "~/server/repo/resources";
import { DELETION_BATCH_SIZE } from "~/server/repo/files";
import { tenantScope } from "~/server/repo/scope";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";
import {
  cleanFileName,
  DELETE_RETRY_MS,
  NOT_CONFIGURED,
  removeTrialFile,
  REQUEST_BATCHES,
  startTrialUpload,
  sweepStaleTrialUploads,
  TRIAL_QUOTA_BYTES,
  UPLOAD_GRACE_MS,
  UPLOAD_URL_TTL_SECONDS,
} from "~/server/uploads";
import worker from "../workers/app";

const db = getDb(env.DB);
const APP = "http://app.localhost";
const MB = 1024 * 1024;

async function workspace() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `u-${user.id.slice(-12)}`;
  const tenant = await createTenant(
    { db, kv: env.KV },
    { ownerUserId: user.id, handle, displayName: "C" },
  );
  const cookie = (await startSession(db, user.id)).split(";")[0];
  const scope = tenantScope(tenant.id);
  const resource = await createResource(scope, db, { title: "My Guide" });
  return { tenantId: tenant.id, scope, cookie, resource };
}

type Reply = {
  fileId?: string;
  url?: string;
  headers?: Record<string, string>;
  file?: unknown;
  error?: string;
};
async function post(id: string, cookie: string, fields: Record<string, string>) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  const res = await exports.default.fetch(`${APP}/resources/${id}/files`, {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: cookie },
    body,
  });
  const json: Reply = res.headers.get("Content-Type")?.includes("json") ? await res.json() : {};
  return { status: res.status, json };
}

const start = (id: string, cookie: string, name: string, size: number, mime = "text/plain") =>
  post(id, cookie, { intent: "start", name, size: String(size), mime });

const bytesUsed = async (tenantId: string) =>
  (await db.select().from(tenants).where(eq(tenants.id, tenantId)))[0].trialBytesUsed;
const fileRow = async (id: string) => (await db.select().from(files).where(eq(files.id, id)))[0];
const age = (id: string, ms: number) =>
  db
    .update(files)
    .set({ createdAt: new Date(Date.now() - ms) })
    .where(eq(files.id, id));

const deletionRow = async (id: string) =>
  (await db.select().from(fileDeletions).where(eq(fileDeletions.id, id)))[0];
const makeDue = (id: string) =>
  db
    .update(fileDeletions)
    .set({ deleteAfter: new Date(0) })
    .where(eq(fileDeletions.id, id));

// `count` removed files of 10 bytes, due one millisecond apart, oldest first.
async function dueDeletions(tenantId: string, count: number) {
  for (let i = 0; i < count; i++) {
    await db.insert(fileDeletions).values({
      id: `${tenantId}-${i}`,
      tenantId,
      objectKey: `tenants/${tenantId}/files/${i}/x.bin`,
      size: 10,
      deleteAfter: new Date(1000 + i),
    });
  }
  await db
    .update(tenants)
    .set({ trialBytesUsed: count * 10 })
    .where(eq(tenants.id, tenantId));
}

// `count` uploads of `size` bytes abandoned over an hour ago.
async function staleUploads(tenantId: string, resourceId: string, count: number, size = 10) {
  const createdAt = new Date(Date.now() - UPLOAD_GRACE_MS - 1000);
  for (let i = 0; i < count; i++) {
    await db.insert(files).values({
      tenantId,
      resourceId,
      objectKey: `tenants/${tenantId}/files/${i}/x.bin`,
      name: "x.bin",
      size,
      mime: "text/plain",
      createdAt,
    });
  }
  await db
    .update(tenants)
    .set({ trialBytesUsed: count * size })
    .where(eq(tenants.id, tenantId));
}

// What R2 does with a presigned PUT, without R2: recompute the signature over the headers the
// request carries, with the URL's own date, and compare.
async function signatureAccepts(signedUrl: string, headers: Record<string, string>) {
  const url = new URL(signedUrl);
  const given = url.searchParams.get("X-Amz-Signature");
  const datetime = url.searchParams.get("X-Amz-Date") ?? "";
  for (const name of ["Algorithm", "Credential", "Date", "SignedHeaders", "Signature"]) {
    url.searchParams.delete(`X-Amz-${name}`);
  }
  const client = new AwsClient({
    accessKeyId: "test-access-key-id",
    secretAccessKey: "test-secret-access-key",
    service: "s3",
    region: "auto",
  });
  const resigned = await client.sign(url, {
    method: "PUT",
    headers,
    aws: { signQuery: true, allHeaders: true, datetime },
  });
  return new URL(resigned.url).searchParams.get("X-Amz-Signature") === given;
}

// Stands in for the browser's PUT to the presigned URL: tests never reach R2's S3 API.
const putObject = (key: string, size: number) => env.TRIAL_BUCKET.put(key, new Uint8Array(size));

describe("POST /resources/:id/files start", () => {
  it("reserves the declared size, records an uploading file and signs a PUT under the tenant", async () => {
    const { tenantId, cookie, resource } = await workspace();
    const { status, json } = await start(
      resource.id,
      cookie,
      "guide v2.pdf",
      1234,
      "application/pdf",
    );
    expect(status).toBe(200);
    const row = await fileRow(json.fileId!);
    expect(row).toMatchObject({
      tenantId,
      resourceId: resource.id,
      location: "trial",
      objectKey: `tenants/${tenantId}/files/${json.fileId}/guide v2.pdf`,
      name: "guide v2.pdf",
      size: 1234,
      mime: "application/pdf",
      kind: "file",
      status: "uploading",
    });
    expect(await bytesUsed(tenantId)).toBe(1234);

    const url = new URL(json.url!);
    expect(url.origin).toBe("https://testaccount.r2.cloudflarestorage.com");
    expect(url.pathname).toBe(
      `/zippitry-trial-local/tenants/${tenantId}/files/${json.fileId}/guide%20v2.pdf`,
    );
    const q = url.searchParams;
    expect(q.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(q.get("X-Amz-Credential")).toMatch(
      /^test-access-key-id\/\d{8}\/auto\/s3\/aws4_request$/,
    );
    expect(q.get("X-Amz-Expires")).toBe(String(UPLOAD_URL_TTL_SECONDS));
    expect(q.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");
    expect(json.headers).toEqual({ "Content-Type": "application/pdf" });
    expect(q.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(json.url).not.toContain("test-secret-access-key");
  });

  it("signs the exact length and type, so another body length or type is refused", async () => {
    const { cookie, resource } = await workspace();
    const { json } = await start(resource.id, cookie, "a.bin", 1000, "application/zip");
    const ok = { "Content-Length": "1000", "Content-Type": "application/zip" };
    expect(await signatureAccepts(json.url!, ok)).toBe(true);
    for (const changed of [
      { ...ok, "Content-Length": "1001" },
      { ...ok, "Content-Length": String(5 * 1024 * MB) },
      { ...ok, "Content-Type": "text/html" },
    ]) {
      expect(await signatureAccepts(json.url!, changed)).toBe(false);
    }
    // A type that is not a bare type/subtype is replaced, since it is signed as a header.
    const odd = await start(resource.id, cookie, "b.bin", 10, "text/html; charset=utf-8\r\nX: y");
    expect(odd.json.headers).toEqual({ "Content-Type": "application/octet-stream" });
    expect(await fileRow(odd.json.fileId!)).toMatchObject({ mime: "application/octet-stream" });
  });

  it("refuses a workspace that is not on trial storage", async () => {
    const { tenantId, cookie, resource } = await workspace();
    await db.update(tenants).set({ storageMode: "byo" }).where(eq(tenants.id, tenantId));
    const res = await start(resource.id, cookie, "a.txt", 10);
    expect(res.status).toBe(409);
    expect(res.json.error).toContain("your own Cloudflare storage");
    expect(await bytesUsed(tenantId)).toBe(0);
  });

  it("refuses past the 50 MB quota, also for racing uploads, without reserving", async () => {
    const { tenantId, cookie, resource } = await workspace();
    expect((await start(resource.id, cookie, "big.zip", TRIAL_QUOTA_BYTES + 1)).status).toBe(413);
    const racing = await Promise.all([
      start(resource.id, cookie, "a.zip", 30 * MB),
      start(resource.id, cookie, "b.zip", 30 * MB),
    ]);
    expect(racing.map((r) => r.status)).toEqual(expect.arrayContaining([200, 413]));
    expect(racing.find((r) => r.status === 413)?.json.error).toContain("50 MB");
    expect(await bytesUsed(tenantId)).toBe(30 * MB);
    expect((await start(resource.id, cookie, "c.zip", 20 * MB)).status).toBe(200);
    expect(await bytesUsed(tenantId)).toBe(TRIAL_QUOTA_BYTES);
  });

  it("refuses empty files, bad names and executables", async () => {
    const { tenantId, cookie, resource } = await workspace();
    for (const [name, size] of [
      ["empty.txt", 0],
      ["neg.txt", -1],
      ["", 10],
      ["  ", 10],
      ["x".repeat(201), 10],
      ["setup.EXE", 10],
      ["run.sh", 10],
      [".exe", 10],
      ["setup.exe.", 10],
      ["setup.exe . .", 10],
      ["page.HTA", 10],
      ["x.lnk", 10],
      ["x.js", 10],
      ["disk.iso", 10],
      ["pkg.msix", 10],
      ["...", 10],
    ] as const) {
      expect((await start(resource.id, cookie, name, size)).status).toBe(400);
    }
    expect(
      (await post(resource.id, cookie, { intent: "start", name: "a", size: "1e3" })).status,
    ).toBe(400);
    expect(await bytesUsed(tenantId)).toBe(0);
    expect(cleanFileName("../a/b\\c.txt")).toBe(".._a_b_c.txt");
    expect(cleanFileName("..")).toBeNull();
    expect(cleanFileName("notes.txt. ")).toBe("notes.txt");
  });

  it("fails closed with a clear error when the trial bucket keys are missing", async () => {
    const { tenantId, scope, resource } = await workspace();
    for (const missing of [
      "TRIAL_BUCKET_NAME",
      "TRIAL_R2_ACCOUNT_ID",
      "TRIAL_R2_ACCESS_KEY_ID",
      "TRIAL_R2_SECRET_ACCESS_KEY",
    ]) {
      const result = await startTrialUpload(
        { ...env, [missing]: "" },
        scope,
        db,
        resource.id,
        "trial",
        {
          name: "a.txt",
          size: 10,
          mime: "",
        },
      );
      expect(result).toEqual({ ok: false, status: 503, error: NOT_CONFIGURED });
    }
    expect(await bytesUsed(tenantId)).toBe(0);
    expect(await db.select().from(files).where(eq(files.tenantId, tenantId))).toEqual([]);
  });

  it("reserves nothing when the file cannot be recorded or the URL cannot be signed", async () => {
    const { tenantId, scope, resource } = await workspace();
    const request = { name: "a.txt", size: 10, mime: "" };
    // No such resource: the foreign key refuses the row, and the reservation goes with it.
    await expect(startTrialUpload(env, scope, db, "missing", "trial", request)).rejects.toThrow(
      /Failed query|FOREIGN KEY/,
    );
    const sign = vi.spyOn(AwsClient.prototype, "sign").mockRejectedValue(new Error("no crypto"));
    try {
      await expect(startTrialUpload(env, scope, db, resource.id, "trial", request)).rejects.toThrow(
        "no crypto",
      );
    } finally {
      sign.mockRestore();
    }
    expect(await bytesUsed(tenantId)).toBe(0);
    expect(await db.select().from(files).where(eq(files.tenantId, tenantId))).toEqual([]);
  });

  it("limits how often a workspace starts uploads, apart from other workspaces", async () => {
    const { tenantId, cookie, resource } = await workspace();
    const other = await workspace();
    const limit = vi
      .spyOn(env.UPLOAD_LIMITER, "limit")
      .mockImplementation(({ key }) => Promise.resolve({ success: key !== `upload:${tenantId}` }));
    try {
      const res = await start(resource.id, cookie, "a.txt", 10);
      expect(res.status).toBe(429);
      expect(res.json.error).toContain("Wait a minute");
      expect((await start(other.resource.id, other.cookie, "a.txt", 10)).status).toBe(200);
    } finally {
      limit.mockRestore();
    }
    expect(await bytesUsed(tenantId)).toBe(0);
  });
});

describe("POST /resources/:id/files complete", () => {
  it("confirms the size by HEAD, swaps the reservation for it, and counts once", async () => {
    const { tenantId, cookie, resource } = await workspace();
    const { json } = await start(resource.id, cookie, "notes.txt", 1000);
    const fileId = json.fileId!;
    // Before the PUT lands there is nothing to confirm.
    expect((await post(resource.id, cookie, { intent: "complete", fileId })).status).toBe(409);
    await putObject((await fileRow(fileId)).objectKey, 600);
    for (let i = 0; i < 2; i++) {
      const done = await post(resource.id, cookie, { intent: "complete", fileId });
      expect(done).toEqual({
        status: 200,
        json: { file: { id: fileId, name: "notes.txt", size: 600 } },
      });
    }
    expect(await fileRow(fileId)).toMatchObject({ status: "ready", size: 600 });
    expect(await bytesUsed(tenantId)).toBe(600);
    // The resource page lists ready files.
    const page = await exports.default.fetch(`${APP}/resources/${resource.id}`, {
      headers: { Cookie: cookie },
    });
    expect(await page.text()).toContain("notes.txt");
  });

  it("counts racing confirms of one upload once, also when its real size is larger", async () => {
    const { tenantId, cookie, resource } = await workspace();
    const { json } = await start(resource.id, cookie, "a.bin", 100);
    const fileId = json.fileId!;
    await putObject((await fileRow(fileId)).objectKey, 150);
    const racing = await Promise.all(
      [1, 2, 3].map(() => post(resource.id, cookie, { intent: "complete", fileId })),
    );
    expect(racing.some((r) => r.status === 200)).toBe(true);
    expect(await fileRow(fileId)).toMatchObject({ status: "ready", size: 150 });
    expect(await bytesUsed(tenantId)).toBe(150);
  });

  it("deletes an object whose real size takes the workspace past the quota", async () => {
    const { tenantId, cookie, resource } = await workspace();
    const first = await start(resource.id, cookie, "a.bin", 40 * MB);
    const second = await start(resource.id, cookie, "b.bin", 1 * MB);
    const key = (await fileRow(second.json.fileId!)).objectKey;
    // The browser sent more than it declared.
    await putObject(key, 20 * MB);
    const res = await post(resource.id, cookie, {
      intent: "complete",
      fileId: second.json.fileId!,
    });
    expect(res.status).toBe(413);
    expect(await fileRow(second.json.fileId!)).toBeUndefined();
    expect(await bytesUsed(tenantId)).toBe(41 * MB);
    await makeDue(second.json.fileId!);
    await sweepStaleTrialUploads(env, db);
    expect(await env.TRIAL_BUCKET.head(key)).toBeNull();
    expect(await bytesUsed(tenantId)).toBe(40 * MB);
    expect(await fileRow(first.json.fileId!)).toMatchObject({ status: "uploading" });
  });
});

async function deleteResourcePage(id: string, cookie: string) {
  const body = new FormData();
  body.append("intent", "delete");
  const res = await exports.default.fetch(`${APP}/resources/${id}`, {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: cookie },
    body,
  });
  expect(res.status).toBe(302);
}

describe("removing files", () => {
  it("keeps the bytes reserved while the URL could still write, then deletes the object", async () => {
    for (const via of ["remove", "resource delete"]) {
      const { tenantId, cookie, resource } = await workspace();
      const { json } = await start(resource.id, cookie, "a.txt", 500);
      const fileId = json.fileId!;
      const key = (await fileRow(fileId)).objectKey;
      if (via === "remove") {
        await post(resource.id, cookie, { intent: "remove", fileId });
      } else await deleteResourcePage(resource.id, cookie);
      // Gone for the creator at once, but a PUT to the still-valid URL lands and stays counted.
      expect(await fileRow(fileId)).toBeUndefined();
      await putObject(key, 500);
      await sweepStaleTrialUploads(env, db);
      expect(await bytesUsed(tenantId)).toBe(500);
      expect(await env.TRIAL_BUCKET.head(key)).not.toBeNull();

      await sweepStaleTrialUploads(env, db, Date.now() + UPLOAD_GRACE_MS);
      expect(await env.TRIAL_BUCKET.head(key)).toBeNull();
      expect(await bytesUsed(tenantId)).toBe(0);
      expect(await deletionRow(fileId)).toBeUndefined();
    }
  });

  it("removes a file older than the window at once", async () => {
    const { tenantId, cookie, resource } = await workspace();
    const { json } = await start(resource.id, cookie, "a.txt", 500);
    const fileId = json.fileId!;
    const key = (await fileRow(fileId)).objectKey;
    await putObject(key, 500);
    await post(resource.id, cookie, { intent: "complete", fileId });
    await age(fileId, UPLOAD_GRACE_MS + 1000);
    expect((await post(resource.id, cookie, { intent: "remove", fileId })).status).toBe(200);
    expect(await env.TRIAL_BUCKET.head(key)).toBeNull();
    expect(await bytesUsed(tenantId)).toBe(0);
  });

  it("frees due space on the tenant's next start, and only once when the cron races it", async () => {
    const { tenantId, cookie, resource } = await workspace();
    const kept = await start(resource.id, cookie, "kept.bin", 10 * MB);
    const gone = await start(resource.id, cookie, "gone.bin", 40 * MB);
    await post(resource.id, cookie, { intent: "remove", fileId: gone.json.fileId! });
    const early = await start(resource.id, cookie, "next.bin", 5 * MB);
    expect(early.status).toBe(413);
    await makeDue(gone.json.fileId!);

    // Hold both runs at the R2 delete, so each has read the record before either finishes it.
    let waiting = 0;
    const release: (() => void)[] = [];
    const gate = new Promise<void>((resolve) => {
      release.push(resolve);
    });
    const bucketDelete = vi.spyOn(env.TRIAL_BUCKET, "delete").mockImplementation(async () => {
      if (++waiting === 2) release[0]();
      await gate;
    });
    try {
      const request = { name: "next.bin", size: 5 * MB, mime: "" };
      const [started] = await Promise.all([
        startTrialUpload(env, tenantScope(tenantId), db, resource.id, "trial", request),
        sweepStaleTrialUploads(env, db),
      ]);
      expect(started.ok).toBe(true);
      expect(waiting).toBe(2);
    } finally {
      bucketDelete.mockRestore();
    }
    expect(await bytesUsed(tenantId)).toBe(15 * MB);
    expect(await fileRow(kept.json.fileId!)).toBeDefined();
  });

  it("retries a failed R2 delete, keeping the bytes reserved until it works", async () => {
    const { tenantId, cookie, resource } = await workspace();
    const { json } = await start(resource.id, cookie, "a.txt", 500);
    const fileId = json.fileId!;
    const key = (await fileRow(fileId)).objectKey;
    await putObject(key, 500);
    await post(resource.id, cookie, { intent: "remove", fileId });
    await makeDue(fileId);
    const bucketDelete = vi
      .spyOn(env.TRIAL_BUCKET, "delete")
      .mockRejectedValue(new Error("R2 down"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(sweepStaleTrialUploads(env, db)).rejects.toThrow("deletion batches failed");
      expect(log).toHaveBeenCalled();
    } finally {
      bucketDelete.mockRestore();
      log.mockRestore();
    }
    expect(await deletionRow(fileId)).toBeDefined();
    expect(await bytesUsed(tenantId)).toBe(500);
    await sweepStaleTrialUploads(env, db, Date.now() + DELETE_RETRY_MS);
    expect(await env.TRIAL_BUCKET.head(key)).toBeNull();
    expect(await deletionRow(fileId)).toBeUndefined();
    expect(await bytesUsed(tenantId)).toBe(0);
  });

  it("deletes a few batches per request and leaves the rest for the next", async () => {
    const { tenantId, cookie, resource } = await workspace();
    const perRequest = REQUEST_BATCHES * DELETION_BATCH_SIZE;
    await dueDeletions(tenantId, 2 * perRequest + 1);
    const { json } = await start(resource.id, cookie, "a.txt", 10);
    expect(await bytesUsed(tenantId)).toBe((perRequest + 1) * 10 + 10);
    await post(resource.id, cookie, { intent: "remove", fileId: json.fileId! });
    expect(await bytesUsed(tenantId)).toBe(10 + 10);
    await deleteResourcePage(resource.id, cookie);
    expect(await bytesUsed(tenantId)).toBe(10);
  });

  it("moves on past batches R2 keeps refusing", async () => {
    const { tenantId, scope, resource } = await workspace();
    await dueDeletions(tenantId, (REQUEST_BATCHES + 1) * DELETION_BATCH_SIZE);
    const refused = REQUEST_BATCHES * DELETION_BATCH_SIZE;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const bucketDelete = vi
      .spyOn(env.TRIAL_BUCKET, "delete")
      .mockImplementation((keys) =>
        [keys].flat().some((key) => Number(key.split("/")[3]) < refused)
          ? Promise.reject(new Error("R2 down"))
          : Promise.resolve(),
      );
    try {
      const { fileId } = await startTrialUpload(env, scope, db, resource.id, "trial", {
        name: "a.txt",
        size: 1,
        mime: "",
      }).then((r) => (r.ok ? r : Promise.reject(new Error(r.error))));
      expect(await bytesUsed(tenantId)).toBe((refused + DELETION_BATCH_SIZE) * 10 + 1);
      // The refused ones are no longer first in line.
      await removeTrialFile(env, scope, db, resource.id, fileId);
      expect(await bytesUsed(tenantId)).toBe(refused * 10 + 1);
      expect((await deletionRow(`${tenantId}-0`)).deleteAfter.getTime()).toBeGreaterThan(
        Date.now(),
      );
    } finally {
      bucketDelete.mockRestore();
      log.mockRestore();
    }
  });
});

describe("POST /resources/:id/files access", () => {
  it("is a 404 for another tenant's resource or file, and refuses unknown intents", async () => {
    const mine = await workspace();
    const other = await workspace();
    expect((await start(other.resource.id, mine.cookie, "a.txt", 10)).status).toBe(404);
    const theirs = await start(other.resource.id, other.cookie, "a.txt", 10);
    for (const intent of ["complete", "remove"]) {
      const res = await post(mine.resource.id, mine.cookie, {
        intent,
        fileId: theirs.json.fileId!,
      });
      expect(res.status).toBe(404);
    }
    expect(await fileRow(theirs.json.fileId!)).toMatchObject({ status: "uploading" });
    expect((await post(mine.resource.id, mine.cookie, { intent: "nope" })).status).toBe(400);
  });

  it("sends signed-out visitors to /login and is read-only unless the workspace is active", async () => {
    const { tenantId, cookie, resource } = await workspace();
    expect((await start(resource.id, "", "a.txt", 10)).status).toBe(302);
    await db.update(tenants).set({ status: "suspended" }).where(eq(tenants.id, tenantId));
    const res = await start(resource.id, cookie, "a.txt", 10);
    expect(res).toEqual({
      status: 403,
      json: { error: "This workspace is suspended, so its files cannot be changed." },
    });
    expect(await bytesUsed(tenantId)).toBe(0);
  });
});

describe("stale upload sweep", () => {
  it("deletes uploads never confirmed, with their objects, and gives the bytes back", async () => {
    const { tenantId, cookie, resource } = await workspace();
    const stale = await start(resource.id, cookie, "stale.bin", 1000);
    const fresh = await start(resource.id, cookie, "fresh.bin", 200);
    const ready = await start(resource.id, cookie, "ready.bin", 30);
    const staleKey = (await fileRow(stale.json.fileId!)).objectKey;
    const readyKey = (await fileRow(ready.json.fileId!)).objectKey;
    await putObject(staleKey, 1000);
    await putObject(readyKey, 30);
    await post(resource.id, cookie, { intent: "complete", fileId: ready.json.fileId! });
    await age(stale.json.fileId!, UPLOAD_GRACE_MS + 1000);
    await age(ready.json.fileId!, UPLOAD_GRACE_MS + 1000);
    expect(await bytesUsed(tenantId)).toBe(1230);

    await worker.scheduled(
      createScheduledController({ scheduledTime: Date.now(), cron: "0 3 * * *" }),
      env,
    );
    expect(await fileRow(stale.json.fileId!)).toBeUndefined();
    // Queued after this run's deletions, so the object goes on the next one.
    expect(await bytesUsed(tenantId)).toBe(1230);
    await sweepStaleTrialUploads(env, db);
    expect(await env.TRIAL_BUCKET.head(staleKey)).toBeNull();
    expect(await fileRow(fresh.json.fileId!)).toMatchObject({ status: "uploading" });
    expect(await fileRow(ready.json.fileId!)).toMatchObject({ status: "ready" });
    expect(await env.TRIAL_BUCKET.head(readyKey)).not.toBeNull();
    expect(await bytesUsed(tenantId)).toBe(230);
  });

  it("clears more than 100 stale uploads across tenants at the real batch size", async () => {
    const a = await workspace();
    const b = await workspace();
    const createdAt = new Date(Date.now() - UPLOAD_GRACE_MS - 1000);
    for (const [w, count] of [
      [a, 110],
      [b, 2 * DELETION_BATCH_SIZE],
    ] as const) {
      for (let i = 0; i < count; i++) {
        await db.insert(files).values({
          tenantId: w.tenantId,
          resourceId: w.resource.id,
          objectKey: `tenants/${w.tenantId}/files/${i}/x.bin`,
          name: "x.bin",
          size: 10,
          mime: "text/plain",
          createdAt,
        });
      }
      // 7 bytes belong to something else and stay.
      await db
        .update(tenants)
        .set({ trialBytesUsed: count * 10 + 7 })
        .where(eq(tenants.id, w.tenantId));
    }
    await putObject(`tenants/${a.tenantId}/files/109/x.bin`, 10);
    await sweepStaleTrialUploads(env, db);
    await sweepStaleTrialUploads(env, db);
    for (const { tenantId } of [a, b]) {
      expect(await db.select().from(files).where(eq(files.tenantId, tenantId))).toEqual([]);
      expect(
        await db.select().from(fileDeletions).where(eq(fileDeletions.tenantId, tenantId)),
      ).toEqual([]);
      expect(await bytesUsed(tenantId)).toBe(7);
    }
    expect(await env.TRIAL_BUCKET.head(`tenants/${a.tenantId}/files/109/x.bin`)).toBeNull();
  });

  it("does at most its number of batches, deletions before new stale uploads", async () => {
    const { tenantId, resource } = await workspace();
    await staleUploads(tenantId, resource.id, DELETION_BATCH_SIZE + 1);
    const left = async () => [
      (await db.select().from(files).where(eq(files.tenantId, tenantId))).length,
      (await db.select().from(fileDeletions).where(eq(fileDeletions.tenantId, tenantId))).length,
    ];
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const event = "uploads: sweep is behind";
    try {
      for (const [expected, logged] of [
        [[1, DELETION_BATCH_SIZE], [[{ event, queue: "stale uploads", batches: 1 }]]],
        [[0, 1], [[{ event, queue: "due deletions", batches: 1 }]]],
        [[0, 0], []],
      ]) {
        log.mockClear();
        await sweepStaleTrialUploads(env, db, Date.now(), 1);
        expect(await left()).toEqual(expected);
        expect(log.mock.calls).toMatchObject(logged);
      }
    } finally {
      log.mockRestore();
    }
  });

  it("frees a workspace's own abandoned uploads on its next start, whatever another left", async () => {
    const a = await workspace();
    const b = await workspace();
    await staleUploads(a.tenantId, a.resource.id, DELETION_BATCH_SIZE + 1, 1);
    await staleUploads(b.tenantId, b.resource.id, 1, 40 * MB);
    expect((await start(b.resource.id, b.cookie, "next.bin", 30 * MB)).status).toBe(200);
    expect(await bytesUsed(b.tenantId)).toBe(30 * MB);
    // Only its own.
    expect(await bytesUsed(a.tenantId)).toBe(DELETION_BATCH_SIZE + 1);
    expect(await db.select().from(files).where(eq(files.tenantId, a.tenantId))).toHaveLength(
      DELETION_BATCH_SIZE + 1,
    );
  });
});
