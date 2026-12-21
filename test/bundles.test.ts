import { env, exports } from "cloudflare:workers";
import { and, eq } from "drizzle-orm";
import { unzipSync } from "fflate";
import { RouterContextProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildBundle, entryNames, zipFiles } from "~/components/editor/build-bundle";
import { BUNDLE_ABANDONED_MS, bundleInfo } from "~/server/bundles";
import { siteContext } from "~/lib/site";
import { action, shouldRevalidate } from "~/routes/resource";
import { getDb } from "~/server/db/client";
import { fileDeletions, files, type Gate, tenants, users } from "~/server/db/schema";
import { dropBundlesFor } from "~/server/repo/bundles";
import { createFile, listReadyFiles, reserveFile } from "~/server/repo/files";
import {
  createResource,
  getResource,
  setResourceBlocks,
  setResourceStatus,
  updateResource,
} from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant } from "~/server/repo/tenants";
import { startSession, tenantContext, userContext } from "~/server/session";
import { unlockCookie } from "~/server/unlock";
import { TRIAL_QUOTA_BYTES, UPLOAD_GRACE_MS } from "~/server/uploads";

const db = getDb(env.DB);
const APP = "http://app.localhost";
const MB = 1024 * 1024;
const GATES: Gate[] = [{ type: "follow", platform: "x", handle: "maker" }];

const fileList = (gated: boolean) => ({
  id: "f",
  type: "fileList",
  props: { gated },
  children: [],
});

// A workspace with a published resource that shows `sizes.length` ready files.
async function creator({ gated = false, list = true, publish = true, sizes = [100, 200] } = {}) {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `b-${user.id.slice(-12)}`;
  const tenant = await createTenant(
    { db, kv: env.KV },
    { ownerUserId: user.id, handle, displayName: "Name" },
  );
  const scope = tenantScope(tenant.id);
  const cookie = (await startSession(db, user.id)).split(";")[0];
  const { id } = await createResource(scope, db, { title: "Guide" });
  if (list) await setResourceBlocks(scope, db, id, [fileList(gated)], 1);
  if (gated) await updateResource(scope, db, id, { gates: GATES });
  if (publish) await setResourceStatus(scope, db, id, "published");
  const owner = { handle, tenantId: tenant.id, scope, cookie, id, files: [] as string[] };
  for (const [i, size] of sizes.entries()) owner.files.push(await readyFile(owner, size, i));
  return owner;
}
type Creator = {
  tenantId: string;
  scope: ReturnType<typeof tenantScope>;
  cookie: string;
  id: string;
};

async function readyFile(owner: Creator, size: number, i: number) {
  const id = crypto.randomUUID();
  await createFile(owner.scope, db, {
    id,
    resourceId: owner.id,
    objectKey: `tenants/${owner.tenantId}/files/${id}/part ${i}.txt`,
    name: `part ${i}.txt`,
    size,
    mime: "text/plain",
    status: "ready",
    createdAt: new Date(Date.now() - 1000 + i),
  });
  const used = (await bytesUsed(owner.tenantId)) + size;
  await db.update(tenants).set({ trialBytesUsed: used }).where(eq(tenants.id, owner.tenantId));
  return id;
}

type Reply = {
  fileId?: string;
  url?: string;
  files?: { id: string; name: string; url: string }[];
  error?: string;
};
async function post(owner: Creator, fields: Record<string, string>, id = owner.id) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  const res = await exports.default.fetch(`${APP}/resources/${id}/files`, {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: owner.cookie },
    body,
  });
  const json: Reply = res.headers.get("Content-Type")?.includes("json") ? await res.json() : {};
  return { status: res.status, json };
}
const sources = (owner: Creator) => post(owner, { intent: "bundle-sources" });
const start = (owner: Creator, ids: string[], size = 400) =>
  post(owner, { intent: "bundle-start", files: ids.join(","), size: String(size) });

const bytesUsed = async (tenantId: string) =>
  (await db.select().from(tenants).where(eq(tenants.id, tenantId)))[0].trialBytesUsed;
const bundles = (owner: Creator) =>
  db
    .select()
    .from(files)
    .where(and(eq(files.resourceId, owner.id), eq(files.kind, "bundle")));
const ageFile = (id: string, ms: number) =>
  db
    .update(files)
    .set({ createdAt: new Date(Date.now() - ms) })
    .where(eq(files.id, id));
const useBytes = (owner: Creator, bytes: number) =>
  db.update(tenants).set({ trialBytesUsed: bytes }).where(eq(tenants.id, owner.tenantId));
const upload = (owner: Creator, size: number) =>
  post(owner, { intent: "start", name: "big.bin", size: String(size), mime: "" });
const queued = async (id: string) =>
  (await db.select().from(fileDeletions).where(eq(fileDeletions.id, id))).length === 1;

// Stands in for the browser: starts the bundle, puts the object in the bucket and confirms it.
async function readyBundle(owner: Creator & { files: string[] }, size = 400) {
  await start(owner, owner.files, size);
  const [row] = await bundles(owner);
  await env.TRIAL_BUCKET.put(row.objectKey, new Uint8Array(size));
  expect((await post(owner, { intent: "complete", fileId: row.id })).status).toBe(200);
  return row.id;
}

async function info(owner: Creator) {
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, owner.tenantId));
  const resource = await getResource(owner.scope, db, owner.id);
  const ready = await listReadyFiles(owner.scope, db, owner.id);
  return bundleInfo(owner.scope, db, tenant, resource, ready);
}

const visit = (handle: string, path: string, cookie?: string) =>
  exports.default.fetch(`http://${handle}.localhost${path}`, {
    redirect: "manual",
    headers: cookie ? { Cookie: cookie } : {},
  });

describe("building the bundle", () => {
  it("hands out short presigned GETs of the resource's ready files", async () => {
    const owner = await creator();
    const { status, json } = await sources(owner);
    expect(status).toBe(200);
    expect(json.files?.map(({ id, name }) => [id, name])).toEqual([
      [owner.files[0], "part 0.txt"],
      [owner.files[1], "part 1.txt"],
    ]);
    const url = new URL(json.files![0].url);
    expect(url.origin).toBe("https://testaccount.r2.cloudflarestorage.com");
    expect(url.pathname).toContain(`/tenants/${owner.tenantId}/files/${owner.files[0]}/`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
  });

  it("is wanted only for a published resource that shows two or more files", async () => {
    expect(await info(await creator())).toEqual({ status: "wanted", size: 0 });
    for (const owner of [
      await creator({ publish: false }),
      await creator({ list: false }),
      await creator({ sizes: [100] }),
    ]) {
      expect((await info(owner)).status).toBe("none");
      expect((await sources(owner)).status).toBe(409);
      expect((await start(owner, owner.files)).status).toBe(409);
      expect(await bundles(owner)).toEqual([]);
    }
    const gone = await creator();
    await db.update(tenants).set({ status: "suspended" }).where(eq(tenants.id, gone.tenantId));
    expect((await info(gone)).status).toBe("none");
    expect((await sources(gone)).status).toBe(403);
    expect((await start(gone, gone.files)).status).toBe(403);
  });

  it("stays inside the workspace", async () => {
    const mine = await creator();
    const other = await creator();
    expect((await post(mine, { intent: "bundle-sources" }, other.id)).status).toBe(404);
    expect((await start({ ...mine, id: other.id }, other.files)).status).toBe(404);
    expect((await start(mine, other.files)).status).toBe(409);
    expect((await start({ ...mine, cookie: "" }, mine.files)).status).toBe(302);
    expect([...(await bundles(mine)), ...(await bundles(other))]).toEqual([]);
    // Removing my file leaves their bundle alone.
    const theirs = await readyBundle(other);
    await post(mine, { intent: "remove", fileId: mine.files[0] });
    expect((await bundles(other)).map((row) => row.id)).toEqual([theirs]);
  });

  it("records one bundle, named by the server, and counts it toward the quota", async () => {
    const owner = await creator();
    const { status, json } = await start(owner, owner.files, 400);
    expect(status).toBe(200);
    expect(await bundles(owner)).toMatchObject([
      {
        id: json.fileId,
        name: "guide.zip",
        size: 400,
        mime: "application/zip",
        status: "uploading",
      },
    ]);
    expect(await bytesUsed(owner.tenantId)).toBe(700);
    expect((await info(owner)).status).toBe("building");
    expect((await sources(owner)).status).toBe(409);
    expect((await start(owner, owner.files)).status).toBe(409);
    expect(await bytesUsed(owner.tenantId)).toBe(700);
  });

  it("lets one of two racing starts through", async () => {
    const owner = await creator();
    const racing = await Promise.all([start(owner, owner.files), start(owner, owner.files)]);
    expect(racing.map((r) => r.status)).toEqual(expect.arrayContaining([200, 409]));
    expect(await bundles(owner)).toHaveLength(1);
    expect(await bytesUsed(owner.tenantId)).toBe(700);
  });

  it("refuses any other set of files than the ready one", async () => {
    const owner = await creator({ sizes: [100, 200, 300] });
    const [a, b, c] = owner.files;
    for (const ids of [[a, b], [a, a, b], [a, b, "nope"], [a, b, c, "nope"], [""]]) {
      expect((await start(owner, ids)).status).toBe(409);
    }
    // The insert itself checks, for a file that changes after the first look.
    const values = {
      id: crypto.randomUUID(),
      resourceId: owner.id,
      objectKey: "k",
      name: "guide.zip",
      size: 1,
      mime: "application/zip",
      uploadId: null,
    };
    const trial = { location: "trial", quota: MB } as const;
    for (const ids of [
      [a, b],
      [a, b, "nope"],
    ]) {
      expect(await reserveFile(owner.scope, db, values, trial, ids)).toBeUndefined();
    }
    expect(await bytesUsed(owner.tenantId)).toBe(600);
    expect(await reserveFile(owner.scope, db, values, trial, [c, a, b])).toBeDefined();
  });

  it("takes more files than D1 takes parameters", async () => {
    const owner = await creator({ sizes: Array.from({ length: 101 }, () => 1) });
    expect((await start(owner, owner.files)).status).toBe(200);
  });

  it("replaces an upload abandoned a while ago", async () => {
    const owner = await creator();
    const { json } = await start(owner, owner.files);
    await db
      .update(files)
      .set({ createdAt: new Date(Date.now() - BUNDLE_ABANDONED_MS - 1000) })
      .where(eq(files.id, json.fileId!));
    expect((await info(owner)).status).toBe("wanted");
    const again = await start(owner, owner.files);
    expect(again.status).toBe(200);
    expect((await bundles(owner)).map((row) => row.id)).toEqual([again.json.fileId]);
    expect(await queued(json.fileId!)).toBe(true);
  });

  it("says when the zip does not fit, before and after zipping, and keeps the files", async () => {
    const owner = await creator({ sizes: [13 * MB, 13 * MB] });
    for (const res of [await sources(owner), await start(owner, owner.files, 26 * MB)]) {
      expect(res.status).toBe(413);
      expect(res.json.error).toContain("one by one");
    }
    expect(await bytesUsed(owner.tenantId)).toBe(26 * MB);
    expect((await visit(owner.handle, `/d/${owner.files[0]}`)).status).toBe(302);
    expect(await (await visit(owner.handle, "/r/guide")).text()).not.toContain("Download all");
  });

  it("releases an abandoned zip before it judges the room", async () => {
    const owner = await creator({ sizes: [10 * MB, 10 * MB] });
    const { json } = await start(owner, owner.files, 20 * MB);
    await ageFile(json.fileId!, UPLOAD_GRACE_MS + 1000);
    await useBytes(owner, 45 * MB);
    expect((await sources(owner)).status).toBe(200);
    expect(await bytesUsed(owner.tenantId)).toBe(25 * MB);
  });

  it("refuses a size that a zip of these files cannot have", async () => {
    const owner = await creator();
    for (const size of [299, 300 + 2 * 2048 + 1, TRIAL_QUOTA_BYTES + 1]) {
      expect((await start(owner, owner.files, size)).status).toBe(400);
    }
    expect(await bytesUsed(owner.tenantId)).toBe(300);
    expect((await start(owner, owner.files, 300 + 2 * 2048)).status).toBe(200);
  });

  it("shares the upload rate limit", async () => {
    const owner = await creator();
    const limit = vi.spyOn(env.UPLOAD_LIMITER, "limit").mockResolvedValue({ success: false });
    try {
      expect((await sources(owner)).status).toBe(429);
      expect((await start(owner, owner.files)).status).toBe(429);
      expect(limit).toHaveBeenCalledWith({ key: `upload:${owner.tenantId}` });
    } finally {
      limit.mockRestore();
    }
  });
});

// Starts and confirms an upload of one more file.
async function addFile(owner: Creator) {
  const { json } = await post(owner, { intent: "start", name: "new.txt", size: "5", mime: "" });
  const [row] = await db.select().from(files).where(eq(files.id, json.fileId!));
  await env.TRIAL_BUCKET.put(row.objectKey, new Uint8Array(5));
  return { id: row.id, complete: () => post(owner, { intent: "complete", fileId: row.id }) };
}

describe("a bundle and its files", () => {
  it("drops a ready bundle once a new file is ready, not before", async () => {
    const owner = await creator();
    const bundle = await readyBundle(owner);
    const cancelled = await addFile(owner);
    await post(owner, { intent: "remove", fileId: cancelled.id });
    const added = await addFile(owner);
    expect((await info(owner)).status).toBe("ready");
    expect((await added.complete()).status).toBe(200);
    expect(await bundles(owner)).toEqual([]);
    expect(await queued(bundle)).toBe(true);
    expect((await visit(owner.handle, `/d/${bundle}`)).status).toBe(404);
    expect((await info(owner)).status).toBe("wanted");
    // Confirming again is not a change: a newer bundle stays.
    const newer = await readyBundle({ ...owner, files: [...owner.files, added.id] });
    await added.complete();
    expect((await bundles(owner)).map((row) => row.id)).toEqual([newer]);
  });

  it("drops a ready bundle with a removed file", async () => {
    const owner = await creator({ sizes: [1, 2, 3] });
    const bundle = await readyBundle(owner);
    await post(owner, { intent: "remove", fileId: owner.files[1] });
    expect(await bundles(owner)).toEqual([]);
    expect(await queued(bundle)).toBe(true);
    expect((await visit(owner.handle, `/d/${bundle}`)).status).toBe(404);
    expect(await listReadyFiles(owner.scope, db, owner.id)).toHaveLength(2);
  });

  it("drops a bundle still uploading, so it can never be confirmed", async () => {
    const owner = await creator({ sizes: [1, 2, 3] });
    const { json } = await start(owner, owner.files);
    await env.TRIAL_BUCKET.put((await bundles(owner))[0].objectKey, new Uint8Array(400));
    await post(owner, { intent: "remove", fileId: owner.files[0] });
    expect((await post(owner, { intent: "complete", fileId: json.fileId! })).status).toBe(404);
    expect((await info(owner)).status).toBe("wanted");
  });

  it("keeps the bundle when the new file turns out not to fit", async () => {
    const owner = await creator();
    const bundle = await readyBundle(owner);
    const { json } = await post(owner, { intent: "start", name: "a.bin", size: "5", mime: "" });
    const [row] = await db.select().from(files).where(eq(files.id, json.fileId!));
    await env.TRIAL_BUCKET.put(row.objectKey, new Uint8Array(10));
    await db
      .update(tenants)
      .set({ trialBytesUsed: TRIAL_QUOTA_BYTES })
      .where(eq(tenants.id, owner.tenantId));
    expect((await post(owner, { intent: "complete", fileId: row.id })).status).toBe(413);
    expect((await bundles(owner)).map((b) => b.id)).toEqual([bundle]);
  });

  it("goes with its resource", async () => {
    const owner = await creator();
    const bundle = await readyBundle(owner);
    const body = new FormData();
    body.append("intent", "delete");
    const res = await exports.default.fetch(`${APP}/resources/${owner.id}`, {
      method: "POST",
      redirect: "manual",
      headers: { Cookie: owner.cookie },
      body,
    });
    expect(res.status).toBe(302);
    expect(await queued(bundle)).toBe(true);
  });
});

describe("a creator's upload and the zips", () => {
  it("removes a zip whose space is free at once, when that makes the upload fit", async () => {
    const owner = await creator();
    const bundle = await readyBundle(owner, 400);
    await ageFile(bundle, UPLOAD_GRACE_MS + 1000);
    await useBytes(owner, TRIAL_QUOTA_BYTES);
    // Not enough even without it: it stays.
    expect((await upload(owner, 401)).status).toBe(413);
    expect((await bundles(owner)).map((row) => row.id)).toEqual([bundle]);
    expect((await upload(owner, 400)).status).toBe(200);
    expect(await bundles(owner)).toEqual([]);
    expect(await queued(bundle)).toBe(false);
    expect(await bytesUsed(owner.tenantId)).toBe(TRIAL_QUOTA_BYTES);
  });

  it("removes no more zips than it needs, and never another workspace's", async () => {
    const owner = await creator();
    const other = await creator();
    const small = await readyBundle(owner, 400);
    const theirs = await readyBundle(other, 400);
    const { id } = await createResource(owner.scope, db, { title: "Second" });
    const large = crypto.randomUUID();
    await createFile(owner.scope, db, {
      id: large,
      resourceId: id,
      objectKey: `tenants/${owner.tenantId}/files/${large}/second.zip`,
      name: "second.zip",
      size: 900,
      mime: "application/zip",
      kind: "bundle",
      status: "ready",
    });
    for (const bundle of [small, large, theirs]) await ageFile(bundle, UPLOAD_GRACE_MS + 1000);
    await useBytes(owner, TRIAL_QUOTA_BYTES);
    expect((await upload(owner, 500)).status).toBe(200);
    expect((await bundles(owner)).map((row) => row.id)).toEqual([small]);
    expect((await bundles(other)).map((row) => row.id)).toEqual([theirs]);
    expect(await bytesUsed(owner.tenantId)).toBe(TRIAL_QUOTA_BYTES - 400);
  });

  it("keeps a young zip and says when it can make way", async () => {
    const owner = await creator();
    const bundle = await readyBundle(owner, 400);
    await ageFile(bundle, UPLOAD_GRACE_MS - 9.5 * 60_000);
    await useBytes(owner, TRIAL_QUOTA_BYTES);
    const res = await upload(owner, 400);
    expect(res.status).toBe(413);
    expect(res.json.error).toContain("“Download all” zip uses the space");
    expect(res.json.error).toContain("about 10 minutes");
    // The zip is not what is in the way of this one.
    expect((await upload(owner, 500)).json.error).not.toContain("Download all");
    expect((await bundles(owner)).map((row) => row.id)).toEqual([bundle]);
    expect(await bytesUsed(owner.tenantId)).toBe(TRIAL_QUOTA_BYTES);
  });

  it("counts every byte once when the zip is being confirmed meanwhile", async () => {
    for (const actual of [400, 350]) {
      const owner = await creator();
      const { json } = await start(owner, owner.files, 400);
      const fileId = json.fileId!;
      await env.TRIAL_BUCKET.put((await bundles(owner))[0].objectKey, new Uint8Array(actual));
      await useBytes(owner, TRIAL_QUOTA_BYTES);
      await ageFile(fileId, UPLOAD_GRACE_MS + 1000);
      const [uploaded, confirmed] = await Promise.all([
        upload(owner, 400),
        post(owner, { intent: "complete", fileId }),
      ]);
      expect(uploaded.status).toBe(200);
      expect([200, 404, 409]).toContain(confirmed.status);
      expect(await bundles(owner)).toEqual([]);
      expect(await bytesUsed(owner.tenantId)).toBe(TRIAL_QUOTA_BYTES);
    }
  });

  it("checks again as it removes them, when the numbers moved after it looked", async () => {
    const owner = await creator();
    const bundle = await readyBundle(owner, 400);
    await ageFile(bundle, UPLOAD_GRACE_MS + 1000);
    await useBytes(owner, 1000);
    const batch = db.batch.bind(db);
    const spy = vi.spyOn(db, "batch").mockImplementationOnce(async (queries) => {
      await useBytes(owner, 1200);
      return batch(queries);
    });
    try {
      expect(await dropBundlesFor(owner.scope, db, 400, 1000, UPLOAD_GRACE_MS)).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect((await bundles(owner)).map((row) => row.id)).toEqual([bundle]);
  });
});

describe("autosave", () => {
  it("reloads the page's data only when the file list comes or goes", async () => {
    const owner = await creator({ list: false });
    let seq = Date.now();
    const save = async (blocks: unknown[]) => {
      const body = new FormData();
      body.append("intent", "save-blocks");
      body.append("blocks", JSON.stringify(blocks));
      body.append("seq", String(seq++));
      const args = { context: new RouterContextProvider(), params: { id: owner.id } };
      args.context.set(siteContext, { kind: "dashboard" });
      const [row] = await db
        .select({ user: users, tenant: tenants })
        .from(tenants)
        .innerJoin(users, eq(users.id, tenants.ownerUserId))
        .where(eq(tenants.id, owner.tenantId));
      args.context.set(userContext, row.user);
      args.context.set(tenantContext, row.tenant);
      const request = new Request(`${APP}/resources/${owner.id}`, {
        method: "POST",
        headers: { "Content-Length": "1000" },
        body,
      });
      const url = new URL(request.url);
      const result = await action({ ...args, request, url, pattern: "/resources/:id" });
      if (result instanceof Response) throw new Error("not data");
      return shouldRevalidate({
        formData: body,
        actionResult: result.data,
        defaultShouldRevalidate: true,
        currentUrl: url,
        currentParams: {},
        nextUrl: url,
        nextParams: {},
      });
    };
    expect(await save([fileList(true)])).toBe(true);
    expect((await info(owner)).status).toBe("wanted");
    expect(await save([fileList(false)])).toBe(false);
    expect(await save([])).toBe(true);
    expect(await save([])).toBe(false);
  });
});

describe("Download all on the resource page", () => {
  it("links to the ready bundle and never lists it as a file", async () => {
    const owner = await creator();
    const page = async () => (await visit(owner.handle, "/r/guide")).text();
    expect(await page()).not.toContain("Download all");
    await start(owner, owner.files, 1536);
    expect(await page()).not.toContain("Download all");
    await db.delete(files).where(eq(files.kind, "bundle"));
    const bundle = await readyBundle(owner, 1536);
    const html = await page();
    expect(html).toMatch(new RegExp(`<a href="/d/${bundle}"[^>]*>Download all \\(1.5 KB\\)</a>`));
    expect(html).not.toContain("guide.zip");
    expect(html.match(/<a href="\/d\//g)).toHaveLength(3);
    const res = await visit(owner.handle, `/d/${bundle}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toContain("guide.zip");
    // The dashboard knows its size, and does not list it either.
    expect(await info(owner)).toEqual({ status: "ready", size: 1536 });
    const dashboard = await exports.default.fetch(`${APP}/resources/${owner.id}`, {
      headers: { Cookie: owner.cookie },
    });
    const text = await dashboard.text();
    expect(text).toContain("Visitors can download all files as one zip (1.5 KB).");
    expect(text).not.toContain("guide.zip");
    expect(text).not.toContain(`tenants/${owner.tenantId}/files/`);
  });

  it("needs the unlock of a gated list, and does not show before it", async () => {
    const owner = await creator({ gated: true });
    const before = await (await visit(owner.handle, "/r/guide.data")).text();
    const bundle = await readyBundle(owner);
    const after = await (await visit(owner.handle, "/r/guide.data")).text();
    expect(after).toBe(before);
    expect((await visit(owner.handle, `/d/${bundle}`)).status).toBe(404);
    const other = await creator({ gated: true });
    const foreign = (await unlockCookie(env, other.tenantId, [], owner.id))!.split(";")[0];
    expect((await visit(owner.handle, `/d/${bundle}`, foreign)).status).toBe(404);
    expect((await visit(other.handle, `/d/${bundle}`, foreign)).status).toBe(404);
    const unlocked = (await unlockCookie(env, owner.tenantId, [], owner.id))!.split(";")[0];
    expect((await visit(owner.handle, `/d/${bundle}`, unlocked)).status).toBe(302);
    expect(await (await visit(owner.handle, "/r/guide", unlocked)).text()).toContain(
      `href="/d/${bundle}"`,
    );
  });

  it("shows in the owner preview without a link", async () => {
    const owner = await creator();
    await readyBundle(owner);
    const res = await exports.default.fetch(`${APP}/resources/${owner.id}/preview`, {
      headers: { Cookie: owner.cookie },
    });
    const html = await res.text();
    expect(html).toContain("Download all (400 B)");
    expect(html).not.toContain("/d/");
  });
});

describe("the zip", () => {
  it("names entries safely and apart", () => {
    expect(
      entryNames(["a.txt", "A.txt", "a (2).txt", "a.txt", "../../etc/x", "C:\\x", "..", "n\n.md"]),
    ).toEqual([
      "a.txt",
      "A (2).txt",
      "a (2) (2).txt",
      "a (3).txt",
      ".._.._etc_x",
      "C__x",
      "file",
      "n_.md",
    ]);
    expect(entryNames([".env", ".env", "__proto__"])).toEqual([".env", ".env (2)", "_proto_"]);
    expect(
      entryNames(["CON", "nul.txt", "com1.tar.gz", "aux .md", "console.txt", "com10"]),
    ).toEqual(["_CON", "_nul.txt", "_com1.tar.gz", "_aux .md", "console.txt", "com10"]);
  });

  it("holds every file as it was", async () => {
    const bytes = new Uint8Array(5000).map((_, i) => i % 7);
    const zip = await zipFiles([
      { name: "a.txt", bytes },
      { name: "a.txt", bytes: new Uint8Array([1]) },
      { name: "日本語.txt", bytes: new Uint8Array() },
    ]);
    // Stored, so never smaller than its files.
    expect(zip.length).toBeGreaterThan(5001);
    const out = unzipSync(zip);
    expect(Object.keys(out)).toEqual(["a.txt", "a (2).txt", "日本語.txt"]);
    expect(out["a.txt"]).toEqual(bytes);
  });
});

// The dashboard and R2, as the browser sees them. Records what the browser sends.
function browser(putStatus: number, failedCompletes = 0, inParts = false) {
  const posts: Record<string, unknown>[] = [];
  const puts: { url: string; body: Blob; headers: Record<string, string> }[] = [];
  vi.stubGlobal(
    "XMLHttpRequest",
    class extends EventTarget {
      upload = new EventTarget();
      status = putStatus;
      url = "";
      headers: Record<string, string> = {};
      open(_method: string, url: string) {
        this.url = url;
      }
      setRequestHeader(name: string, value: string) {
        this.headers[name] = value;
      }
      getResponseHeader() {
        return `"etag-${puts.length}"`;
      }
      send(body: Blob) {
        puts.push({ url: this.url, body, headers: this.headers });
        this.dispatchEvent(new Event("load"));
      }
    },
  );
  const answers: Record<string, unknown> = {
    "bundle-sources": {
      files: [
        { id: "1", name: "a.txt", url: "https://r2.test/1" },
        { id: "2", name: "b.txt", url: "https://r2.test/2" },
      ],
    },
    "bundle-start": inParts
      ? { fileId: "z", partSize: 200 }
      : { fileId: "z", url: "https://r2.test/z", headers: { "Content-Type": "zip" } },
    part: { url: "https://r2.test/part" },
  };
  vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
    if (!(init.body instanceof FormData)) return Promise.resolve(new Response(`bytes of ${url}`));
    const intent = init.body.get("intent");
    const fields = Object.fromEntries(init.body);
    posts.push({ path: url, ...fields });
    if (intent === "complete" && failedCompletes-- > 0) {
      return Promise.resolve(Response.json({ error: "down" }, { status: 502 }));
    }
    return Promise.resolve(Response.json((typeof intent === "string" && answers[intent]) || {}));
  });
  return { posts, puts };
}

describe("buildBundle", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("zips what R2 holds and uploads it there", async () => {
    const { posts, puts } = browser(200);
    await buildBundle("r");
    expect(puts).toHaveLength(1);
    const { url, body, headers } = puts[0];
    expect([url, headers]).toEqual(["https://r2.test/z", { "Content-Type": "zip" }]);
    const out = unzipSync(new Uint8Array(await body.arrayBuffer()));
    expect(new TextDecoder().decode(out["b.txt"])).toBe("bytes of https://r2.test/2");
    const path = "/resources/r/files";
    expect(posts).toEqual([
      { path, intent: "bundle-sources" },
      { path, intent: "bundle-start", files: "1,2", size: String(body.size) },
      { path, intent: "complete", fileId: "z" },
    ]);
  });

  it("sends a large zip in parts", async () => {
    const { posts, puts } = browser(200, 0, true);
    await buildBundle("r");
    const size = Number(posts[1].size);
    expect(size).toBeGreaterThan(200);
    expect(puts.reduce((sum, { body }) => sum + body.size, 0)).toBe(size);
    const etags = puts.map((_, i) => `"etag-${i + 1}"`);
    expect(posts.filter((sent) => sent.intent === "part")).toHaveLength(puts.length);
    const last = posts.at(-1);
    expect(last).toMatchObject({ intent: "complete", fileId: "z" });
    expect(JSON.parse(String(last?.etags))).toEqual(etags);
  });

  it("confirms again after a failure that may pass, keeping the zip", async () => {
    const { posts } = browser(200, 1);
    await buildBundle("r");
    expect(posts.slice(2).map((sent) => sent.intent)).toEqual(["complete", "complete"]);
  });

  it("cancels the upload when it fails", async () => {
    const { posts } = browser(403);
    await expect(buildBundle("r")).rejects.toThrow("Something went wrong");
    expect(posts.at(-1)).toMatchObject({ intent: "remove", fileId: "z" });
  });
});
