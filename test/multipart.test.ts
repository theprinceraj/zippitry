import { AwsClient } from "aws4fetch";
import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getDb } from "~/server/db/client";
import { files, tenants, users } from "~/server/db/schema";
import {
  abortMultipart,
  completeMultipart,
  createMultipart,
  MULTIPART_THRESHOLD_BYTES,
  parseEtags,
  PART_SIZE_BYTES,
  PART_URL_TTL_SECONDS,
  partCount,
  signPart,
} from "~/server/multipart";
import { createFile } from "~/server/repo/files";
import { createResource } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";
import { MULTIPART_GRACE_MS, signAndReserve, signUpload, sweepUploads } from "~/server/uploads";

const db = getDb(env.DB);
const APP = "http://app.localhost";
const MB = 1024 * 1024;
const SIZE = 150 * MB; // five parts: four of 32 MiB and one of 22 MiB
const ETAGS = JSON.stringify(["a1", "b2", "c3", "d4", "e5"].map((etag) => `"${etag}"`));

const client = new AwsClient({
  accessKeyId: "test-access-key-id",
  secretAccessKey: "test-secret-access-key",
  service: "s3",
  region: "auto",
});
const signer = { client, objectUrl: (key: string) => new URL(`https://r2.test/bucket/${key}`) };

const CREATED =
  "<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>";
const s3Error = (code: string) => `<?xml version="1.0"?>\n<Error><Code>${code}</Code></Error>`;

// Stands in for R2's S3 API: answers every request the same and records it.
function mockR2(body: string | null, status = 200) {
  const sent: { method: string; url: URL; headers: Headers; body: string }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    sent.push({
      method: request.method,
      url: new URL(request.url),
      headers: request.headers,
      body: await request.text(),
    });
    return new Response(body, { status });
  });
  return sent;
}
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});
afterEach(() => vi.restoreAllMocks());

describe("signUpload", () => {
  it("starts a multipart upload only above 100 MB", async () => {
    const sent = mockR2(CREATED);
    const single = await signUpload(signer, "k", MULTIPART_THRESHOLD_BYTES, "video/mp4");
    expect(single).toHaveProperty("url");
    expect(sent).toHaveLength(0);

    const parts = await signUpload(signer, "k", MULTIPART_THRESHOLD_BYTES + 1, "video/mp4");
    expect(parts).toEqual({ uploadId: "up-1", partSize: PART_SIZE_BYTES });
    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe("POST");
    expect(sent[0].url.href).toBe("https://r2.test/bucket/k?uploads=");
    expect(sent[0].headers.get("Content-Type")).toBe("video/mp4");
    expect(sent[0].headers.get("Authorization")).toContain("AWS4-HMAC-SHA256");
  });

  it("fits R2's part limits at the 2 GB file limit", () => {
    expect(PART_SIZE_BYTES).toBeGreaterThanOrEqual(5 * MB);
    expect(partCount(2 * 1024 * MB)).toBeLessThanOrEqual(10_000);
  });

  it("throws, without the signed URL, when R2 gives no usable upload ID", async () => {
    for (const [body, status] of [
      [s3Error("AccessDenied"), 403],
      ["<UploadId>a&lt;b</UploadId>", 200],
      ["", 200],
    ] as const) {
      mockR2(body, status);
      await expect(createMultipart(signer, "k", "a/b")).rejects.toThrow(
        /^multipart: create failed \(\d+ [\w ]+\)$/,
      );
    }
  });
});

describe("signPart", () => {
  it("signs the host, the part's exact length, its number and the upload ID", async () => {
    for (const [partNumber, length] of [
      [1, PART_SIZE_BYTES],
      [5, 22 * MB],
    ]) {
      const signed = new URL((await signPart(signer, "k", "up/+=1", SIZE, partNumber))!);
      const q = signed.searchParams;
      expect(q.get("partNumber")).toBe(String(partNumber));
      expect(q.get("uploadId")).toBe("up/+=1");
      expect(q.get("X-Amz-Expires")).toBe(String(PART_URL_TTL_SECONDS));
      expect(q.get("X-Amz-SignedHeaders")).toBe("content-length;host");

      // As R2 does: sign again what the request carries and compare.
      const resign = async (contentLength: number, change: Record<string, string> = {}) => {
        const url = signer.objectUrl("k");
        for (const name of ["partNumber", "uploadId", "X-Amz-Expires"]) {
          url.searchParams.set(name, change[name] ?? q.get(name)!);
        }
        const again = await client.sign(url, {
          method: "PUT",
          headers: { "Content-Length": String(contentLength) },
          aws: { signQuery: true, allHeaders: true, datetime: q.get("X-Amz-Date")! },
        });
        return new URL(again.url).searchParams.get("X-Amz-Signature");
      };
      const signature = q.get("X-Amz-Signature");
      expect(await resign(length)).toBe(signature);
      expect(await resign(length + 1)).not.toBe(signature);
      expect(await resign(length, { partNumber: "2" })).not.toBe(signature);
      expect(await resign(length, { uploadId: "other" })).not.toBe(signature);
    }
  });

  it("refuses a part the file does not have", async () => {
    for (const partNumber of [0, 6, 1.5, Number.NaN]) {
      expect(await signPart(signer, "k", "up-1", SIZE, partNumber)).toBeNull();
    }
  });
});

describe("completing and aborting", () => {
  it("accepts only one plain ETag for every part", () => {
    expect(parseEtags(ETAGS, SIZE)).toEqual(["a1", "b2", "c3", "d4", "e5"]);
    for (const bad of [
      "",
      "{}",
      "[1,2,3,4,5]",
      '["a","b","c","d"]',
      '["a","b","c","d","e","f"]',
      '["a","b","c","d",""]',
      '["a","b","c","d","</ETag>"]',
      JSON.stringify(["a", "b", "c", "d", "e".repeat(129)]),
      `${ETAGS}${" ".repeat(1000)}`,
    ]) {
      expect(parseEtags(bad, SIZE)).toBeNull();
    }
  });

  it("sends the numbered ETags, and takes an error inside a 200 as a failure", async () => {
    const sent = mockR2("<CompleteMultipartUploadResult/>");
    expect(await completeMultipart(signer, "k", "up-1", ["a1", "b2"])).toBe("done");
    expect(sent[0].method).toBe("POST");
    expect(sent[0].url.href).toBe("https://r2.test/bucket/k?uploadId=up-1");
    expect(sent[0].body).toBe(
      '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"a1"</ETag></Part>' +
        '<Part><PartNumber>2</PartNumber><ETag>"b2"</ETag></Part></CompleteMultipartUpload>',
    );
    const log = quiet();
    mockR2(s3Error("InternalError"), 200);
    expect(await completeMultipart(signer, "k", "up-1", ["a1"])).toBe("retry");
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "multipart: complete failed",
        status: 200,
        code: "InternalError",
      }),
    );
    // Already completed, or aborted: the HEAD after it decides.
    mockR2(s3Error("NoSuchUpload"), 404);
    expect(await completeMultipart(signer, "k", "up-1", ["a1"])).toBe("done");
  });

  it("aborts, taking an unknown upload as done and only logging a failure", async () => {
    const log = quiet();
    const sent = mockR2(null, 204);
    await abortMultipart(signer, "k", "up-1");
    expect(sent[0].method).toBe("DELETE");
    expect(sent[0].url.href).toBe("https://r2.test/bucket/k?uploadId=up-1");
    mockR2(s3Error("NoSuchUpload"), 404);
    await abortMultipart(signer, "k", "up-1");
    expect(log).not.toHaveBeenCalled();
    mockR2(s3Error("InternalError"), 500);
    await abortMultipart(signer, "k", "up-1");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("down"));
    await abortMultipart(signer, "k", "up-1");
    expect(log).toHaveBeenCalledTimes(2);
  });
});

// A workspace with an upload of `size` bytes in progress. Inserted directly: the trial quota
// refuses a `start` this large.
async function uploading(size = SIZE) {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const tenant = await createTenant(
    { db, kv: env.KV },
    { ownerUserId: user.id, handle: `m-${user.id.slice(-12)}`, displayName: "C" },
  );
  const cookie = (await startSession(db, user.id)).split(";")[0];
  const scope = tenantScope(tenant.id);
  const resource = await createResource(scope, db, { title: "My Guide" });
  const file = await createFile(scope, db, {
    resourceId: resource.id,
    location: "trial",
    objectKey: `tenants/${tenant.id}/files/x/big.zip`,
    name: "big.zip",
    size,
    mime: "application/zip",
    uploadId: size > MULTIPART_THRESHOLD_BYTES ? "up-1" : null,
  });
  const post = async (fields: Record<string, string>) => {
    const body = new FormData();
    for (const [name, value] of Object.entries(fields)) body.append(name, value);
    const res = await exports.default.fetch(`${APP}/resources/${resource.id}/files`, {
      method: "POST",
      headers: { Cookie: cookie },
      body,
    });
    const json: { url?: string; file?: unknown; error?: string } = await res.json();
    return { status: res.status, json };
  };
  return { tenantId: tenant.id, scope, resource, file, post };
}
const fileRow = async (id: string) => (await db.select().from(files).where(eq(files.id, id)))[0];

const bytesUsed = async (tenantId: string) =>
  (await db.select().from(tenants).where(eq(tenants.id, tenantId)))[0].trialBytesUsed;

const room = (quota: number) => ({ location: "trial", quota }) as const;
const request = (resourceId: string) => {
  const id = crypto.randomUUID();
  return { id, resourceId, objectKey: `k/${id}`, name: "big.zip", size: SIZE, mime: "a/b" };
};

describe("reserving a multipart upload", () => {
  it("reserves nothing when R2 does not create the upload", async () => {
    const { tenantId, scope, resource } = await uploading();
    const row = request(resource.id);
    mockR2(s3Error("InternalError"), 500);
    await expect(signAndReserve(signer, scope, db, row, room(SIZE))).rejects.toThrow(
      "create failed",
    );
    expect(await fileRow(row.id)).toBeUndefined();
    expect(await bytesUsed(tenantId)).toBe(0);
  });

  it("aborts the upload when the reservation is refused or fails, and only then", async () => {
    const { tenantId, scope, resource } = await uploading();
    const sent = mockR2(CREATED);
    const methods = () => sent.splice(0).map((r) => r.method);
    const refused = request(resource.id);
    expect(await signAndReserve(signer, scope, db, refused, room(SIZE - 1))).toBeNull();
    expect(sent[1].url.searchParams.get("uploadId")).toBe("up-1");
    expect(methods()).toEqual(["POST", "DELETE"]);
    // The resource was deleted meanwhile, so the insert fails.
    const orphan = request(crypto.randomUUID());
    await expect(signAndReserve(signer, scope, db, orphan, room(SIZE))).rejects.toThrow(
      "FOREIGN KEY",
    );
    expect(methods()).toEqual(["POST", "DELETE"]);
    expect(await bytesUsed(tenantId)).toBe(0);

    const row = request(resource.id);
    expect(await signAndReserve(signer, scope, db, row, room(SIZE))).toMatchObject({
      uploadId: "up-1",
    });
    expect(methods()).toEqual(["POST"]);
    expect(await bytesUsed(tenantId)).toBe(SIZE);

    // Abandoned: the sweep queues it, deletes what a late complete may have written, and gives
    // the bytes back.
    const later = Date.now() + MULTIPART_GRACE_MS + 1000;
    await env.TRIAL_BUCKET.put(row.objectKey, "joined");
    await sweepUploads(env, db, later);
    expect(await fileRow(row.id)).toBeUndefined();
    await sweepUploads(env, db, later);
    expect(await env.TRIAL_BUCKET.head(row.objectKey)).toBeNull();
    expect(await bytesUsed(tenantId)).toBe(0);
  });
});

describe("POST /resources/:id/files for a multipart upload", () => {
  it("signs parts for the key of the tenant's own file", async () => {
    const { file, post } = await uploading();
    const part = { intent: "part", fileId: file.id, partNumber: "2" };
    const { status, json } = await post(part);
    expect(status).toBe(200);
    expect(new URL(json.url!).pathname).toBe(`/zippitry-trial-local/${file.objectKey}`);
    expect(json.url).not.toContain("test-secret-access-key");
    // Only `start` is rate limited: a long upload must never run into the limit.
    vi.spyOn(env.UPLOAD_LIMITER, "limit").mockResolvedValue({ success: false });
    expect((await post(part)).status).toBe(200);
    for (const bad of [{ partNumber: "6" }, { partNumber: "1e0" }]) {
      expect((await post({ ...part, ...bad })).status).toBe(400);
    }
    const other = await uploading();
    expect((await other.post(part)).status).toBe(404);
    const small = await uploading(10);
    expect((await small.post({ ...part, fileId: small.file.id })).status).toBe(400);
  });

  it("joins the parts, then confirms the file by HEAD", async () => {
    const { file, post } = await uploading();
    const complete = { intent: "complete", fileId: file.id, etags: ETAGS };
    const sent = mockR2("<CompleteMultipartUploadResult/>");
    expect((await post({ ...complete, etags: '["a1"]' })).status).toBe(400);
    expect(sent).toHaveLength(0);
    // R2 said yes, but no object is there yet.
    expect((await post(complete)).status).toBe(502);
    expect(sent[0].url.pathname).toBe(`/zippitry-trial-local/${file.objectKey}`);

    await env.TRIAL_BUCKET.put(file.objectKey, "joined");
    expect(await post(complete)).toEqual({
      status: 200,
      json: { file: { id: file.id, name: "big.zip", size: 6 } },
    });
    expect(await fileRow(file.id)).toMatchObject({ status: "ready", size: 6 });
  });

  it("leaves the file unconfirmed when R2 cannot join the parts", async () => {
    quiet();
    const { file, post } = await uploading();
    mockR2(s3Error("InvalidPart"), 400);
    const complete = { intent: "complete", fileId: file.id, etags: ETAGS };
    expect((await post(complete)).status).toBe(409);
    expect(await fileRow(file.id)).toMatchObject({ status: "uploading" });
  });

  it("answers 502 to a failure that may pass, and a later try completes", async () => {
    quiet();
    const { file, post } = await uploading();
    const complete = { intent: "complete", fileId: file.id, etags: ETAGS };
    for (const [code, status] of [
      ["InternalError", 200],
      ["SlowDown", 503],
      ["TooManyRequests", 429],
      ["Unknown", 500],
    ] as const) {
      mockR2(s3Error(code), status);
      expect((await post(complete)).status).toBe(502);
    }
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("down"));
    expect((await post(complete)).status).toBe(502);

    // The lost answer was a success: R2 no longer knows the upload, and the object is there.
    await env.TRIAL_BUCKET.put(file.objectKey, "joined");
    mockR2(s3Error("NoSuchUpload"), 404);
    expect((await post(complete)).status).toBe(200);
  });

  it("deletes an object joined after its file was removed, but not a confirmed one", async () => {
    for (const racer of ["remove", "complete"]) {
      const { file, post } = await uploading();
      // Past the grace, so the remove deletes the object at once and leaves no record.
      await db
        .update(files)
        .set({ createdAt: new Date(0) })
        .where(eq(files.id, file.id));
      let raced = false;
      let racerStatus = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        if (!raced) {
          raced = true;
          if (racer === "complete") await env.TRIAL_BUCKET.put(file.objectKey, "joined");
          const fields = { intent: racer, fileId: file.id, etags: ETAGS };
          racerStatus = (await post(fields)).status;
          await env.TRIAL_BUCKET.put(file.objectKey, "joined");
        }
        return new Response("<CompleteMultipartUploadResult/>");
      });
      const complete = { intent: "complete", fileId: file.id, etags: ETAGS };
      expect((await post(complete)).status).toBe(racer === "complete" ? 200 : 409);
      const kept = await env.TRIAL_BUCKET.head(file.objectKey);
      expect(racerStatus).toBe(200);
      expect(kept !== null).toBe(racer === "complete");
    }
  });

  it("lets two overlapping completes both succeed, so the file stays", async () => {
    quiet();
    // The browser lost the first answer and tried again: a single PUT, then parts, where R2
    // refuses or no longer knows the second join.
    for (const second of [null, "InvalidPart", "NoSuchUpload"]) {
      const { tenantId, file, post } = await uploading(second ? SIZE : 6);
      await env.TRIAL_BUCKET.put(file.objectKey, "joined");
      // The reservation, and 5 bytes of another file.
      const used = { trialBytesUsed: file.size + 5 };
      await db.update(tenants).set(used).where(eq(tenants.id, tenantId));
      let joins = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
        ++joins === 1
          ? new Response("<CompleteMultipartUploadResult/>")
          : new Response(s3Error(second ?? ""), { status: 400 }),
      );
      // Both have read the row as uploading before either confirms it.
      const object = await env.TRIAL_BUCKET.head(file.objectKey);
      let waiting = 0;
      vi.spyOn(env.TRIAL_BUCKET, "head").mockImplementation(async () => {
        waiting++;
        await vi.waitUntil(() => waiting === 2);
        return object;
      });
      const complete = { intent: "complete", fileId: file.id, ...(second && { etags: ETAGS }) };
      const answers = await Promise.all([post(complete), post(complete)]);
      expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
      expect(answers[1].json).toEqual(answers[0].json);
      vi.restoreAllMocks();
      quiet();
      expect(await fileRow(file.id)).toMatchObject({ status: "ready", size: 6 });
      expect(await env.TRIAL_BUCKET.head(file.objectKey)).not.toBeNull();
      expect(await bytesUsed(tenantId)).toBe(6 + 5);
    }
  });

  it("aborts the upload when the file is removed, even if R2 refuses", async () => {
    quiet();
    for (const status of [204, 500]) {
      const { file, post } = await uploading();
      const sent = mockR2(null, status);
      const res = await post({ intent: "remove", fileId: file.id });
      expect(res.status).toBe(200);
      expect(sent.map((r) => [r.method, r.url.searchParams.get("uploadId")])).toEqual([
        ["DELETE", "up-1"],
      ]);
      expect(await fileRow(file.id)).toBeUndefined();
    }
  });
});
