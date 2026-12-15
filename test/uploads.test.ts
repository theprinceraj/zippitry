import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/client";
import { files, tenants, users } from "~/server/db/schema";
import { createResource } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";
import {
  cleanFileName,
  NOT_CONFIGURED,
  startTrialUpload,
  TRIAL_QUOTA_BYTES,
  UPLOAD_URL_TTL_SECONDS,
} from "~/server/uploads";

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

type Reply = { fileId?: string; url?: string; file?: unknown; error?: string };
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
    expect(q.get("X-Amz-SignedHeaders")).toBe("host");
    expect(q.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(json.url).not.toContain("test-secret-access-key");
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
    ] as const) {
      expect((await start(resource.id, cookie, name, size)).status).toBe(400);
    }
    expect(
      (await post(resource.id, cookie, { intent: "start", name: "a", size: "1e3" })).status,
    ).toBe(400);
    expect(await bytesUsed(tenantId)).toBe(0);
    expect(cleanFileName("../a/b\\c.txt")).toBe(".._a_b_c.txt");
    expect(cleanFileName("..")).toBeNull();
  });

  it("fails closed with a clear error when the trial bucket keys are missing", async () => {
    const { tenantId, scope, resource } = await workspace();
    for (const missing of [
      "TRIAL_BUCKET_NAME",
      "TRIAL_R2_ACCOUNT_ID",
      "TRIAL_R2_ACCESS_KEY_ID",
      "TRIAL_R2_SECRET_ACCESS_KEY",
    ]) {
      const result = await startTrialUpload({ ...env, [missing]: "" }, scope, db, resource.id, {
        name: "a.txt",
        size: 10,
        mime: "",
      });
      expect(result).toEqual({ ok: false, status: 503, error: NOT_CONFIGURED });
    }
    expect(await bytesUsed(tenantId)).toBe(0);
    expect(await db.select().from(files).where(eq(files.tenantId, tenantId))).toEqual([]);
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
    expect(await env.TRIAL_BUCKET.head(key)).toBeNull();
    expect(await bytesUsed(tenantId)).toBe(40 * MB);
    expect(await fileRow(first.json.fileId!)).toMatchObject({ status: "uploading" });
  });
});

describe("POST /resources/:id/files remove", () => {
  it("deletes the row and object and gives the bytes back", async () => {
    const { tenantId, cookie, resource } = await workspace();
    const { json } = await start(resource.id, cookie, "a.txt", 500);
    const key = (await fileRow(json.fileId!)).objectKey;
    await putObject(key, 500);
    await post(resource.id, cookie, { intent: "complete", fileId: json.fileId! });
    expect(
      (await post(resource.id, cookie, { intent: "remove", fileId: json.fileId! })).status,
    ).toBe(200);
    expect(await fileRow(json.fileId!)).toBeUndefined();
    expect(await env.TRIAL_BUCKET.head(key)).toBeNull();
    expect(await bytesUsed(tenantId)).toBe(0);
  });

  it("goes with its resource when the resource is deleted", async () => {
    const { tenantId, cookie, resource } = await workspace();
    const { json } = await start(resource.id, cookie, "a.txt", 500);
    const key = (await fileRow(json.fileId!)).objectKey;
    await putObject(key, 500);
    const body = new FormData();
    body.append("intent", "delete");
    const res = await exports.default.fetch(`${APP}/resources/${resource.id}`, {
      method: "POST",
      redirect: "manual",
      headers: { Cookie: cookie },
      body,
    });
    expect(res.status).toBe(302);
    expect(await fileRow(json.fileId!)).toBeUndefined();
    expect(await env.TRIAL_BUCKET.head(key)).toBeNull();
    expect(await bytesUsed(tenantId)).toBe(0);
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
