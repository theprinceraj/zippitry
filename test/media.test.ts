// Uploaded images in public image blocks (#35, SPEC §6.3): `media` files, signed at render time.
import { env, exports } from "cloudflare:workers";
import { eq, inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/client";
import { uuidv7 } from "~/server/db/ids";
import { type Block, fileDeletions, files, resources, tenants, users } from "~/server/db/schema";
import { SAVE_STALE } from "~/lib/autosave";
import { listReadyFiles, MEDIA_UNUSED_MS, reserveFile } from "~/server/repo/files";
import { createResource, setResourceStatus } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";
import { MEDIA_MAX_BYTES, sweepUploads, TRIAL_QUOTA_BYTES } from "~/server/uploads";

const db = getDb(env.DB);
const APP = "http://app.localhost";

async function workspace() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `i-${user.id.slice(-12)}`;
  const tenant = await createTenant(
    { db, kv: env.KV },
    { ownerUserId: user.id, handle, displayName: "C" },
  );
  const cookie = (await startSession(db, user.id)).split(";")[0];
  const scope = tenantScope(tenant.id);
  const resource = await createResource(scope, db, { title: "My Guide" });
  return { tenantId: tenant.id, handle, scope, cookie, resource };
}

async function post(path: string, cookie: string, fields: Record<string, string>) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  return exports.default.fetch(`${APP}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: cookie },
    body,
  });
}
const startMedia = async (id: string, cookie: string, name: string, size: number, mime: string) => {
  const res = await post(`/resources/${id}/files`, cookie, {
    intent: "start",
    media: "1",
    name,
    size: String(size),
    mime,
  });
  return { status: res.status, json: await res.json<{ fileId?: string; error?: string }>() };
};
const fileRow = async (id: string) => (await db.select().from(files).where(eq(files.id, id)))[0];

// Starts, "PUTs" (straight into the bucket, as the browser would) and confirms an image.
async function uploadImage(id: string, cookie: string, name = "photo.png", size = 100) {
  const { json } = await startMedia(id, cookie, name, size, "image/png");
  const row = await fileRow(json.fileId!);
  await env.TRIAL_BUCKET.put(row.objectKey, new Uint8Array(size));
  const res = await post(`/resources/${id}/files`, cookie, { intent: "complete", fileId: row.id });
  expect(res.status).toBe(200);
  return row;
}

const image = (id: string, fileId: string, gated = false): Block => ({
  id,
  type: "image",
  props: { gated, alt: "A photo", fileId },
  children: [],
});
let seq = 1;
const save = (id: string, cookie: string, blocks: Block[]) =>
  post(`/resources/${id}`, cookie, {
    intent: "save-blocks",
    blocks: JSON.stringify(blocks),
    seq: String(seq++),
  });
const blocksOf = async (id: string) =>
  (await db.select().from(resources).where(eq(resources.id, id)))[0].blocks;
const LINK = "https://cdn.example.com/a.png";
const unusedFor = (id: string, ms: number) =>
  db
    .update(files)
    .set({ unusedSince: new Date(Date.now() - ms) })
    .where(eq(files.id, id));
const queued = async (id: string) =>
  (await db.select().from(fileDeletions).where(eq(fileDeletions.id, id))).length > 0;

describe("uploading an image", () => {
  it("records a media file of the checked image type, counted in the trial quota", async () => {
    const { tenantId, cookie, resource } = await workspace();
    const { status, json } = await startMedia(resource.id, cookie, "Photo.JPG", 1000, "image/jpeg");
    expect(status).toBe(200);
    expect(await fileRow(json.fileId!)).toMatchObject({
      kind: "media",
      mime: "image/jpeg",
      status: "uploading",
      location: "trial",
    });
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId));
    expect(tenant.trialBytesUsed).toBe(1000);
  });

  it("refuses SVG, other types, a type that does not match the name, and over 10 MB", async () => {
    const { cookie, resource } = await workspace();
    for (const [name, mime] of [
      ["logo.svg", "image/svg+xml"],
      ["logo.svg", "image/png"],
      ["photo.png", "image/svg+xml"],
      ["photo.png", "image/jpeg"],
      ["notes.pdf", "application/pdf"],
      ["photo", "image/png"],
      ["photo.bmp", "image/bmp"],
    ]) {
      const { status, json } = await startMedia(resource.id, cookie, name, 100, mime);
      expect(status).toBe(400);
      expect(json.error).toContain("PNG, JPEG, WebP or GIF");
    }
    const big = await startMedia(resource.id, cookie, "big.gif", MEDIA_MAX_BYTES + 1, "image/gif");
    expect(big.status).toBe(413);
    expect(await db.select().from(files).where(eq(files.resourceId, resource.id))).toEqual([]);
  });

  it("is never one of the resource's listed or zipped files", async () => {
    const { scope, cookie, resource } = await workspace();
    const media = await uploadImage(resource.id, cookie);
    expect(await listReadyFiles(scope, db, resource.id)).toEqual([]);
    // A zip of it is refused: a bundle holds exactly the resource's ready files.
    const zip = {
      id: uuidv7(),
      resourceId: resource.id,
      objectKey: "zip",
      name: "a.zip",
      size: 10,
      mime: "application/zip",
      uploadId: null,
    };
    const target = { location: "trial" as const, quota: TRIAL_QUOTA_BYTES };
    expect(await reserveFile(scope, db, zip, target, [media.id])).toBeUndefined();
  });
});

describe("image blocks with an uploaded image", () => {
  it("signs a 1 h inline GET of the stored type for shown blocks only, on a private page", async () => {
    const { handle, scope, cookie, resource } = await workspace();
    const shown = await uploadImage(resource.id, cookie, "shown.png");
    const hidden = await uploadImage(resource.id, cookie, "hidden.png");
    const blocks = [image("a", shown.id), image("b", hidden.id, true)];
    expect((await save(resource.id, cookie, blocks)).status).toBe(200);
    await setResourceStatus(scope, db, resource.id, "published");

    for (const res of [
      await exports.default.fetch(`http://${handle}.localhost/r/my-guide`),
      await exports.default.fetch(`${APP}/resources/${resource.id}/preview`, {
        headers: { Cookie: cookie },
      }),
    ]) {
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      const html = await res.text();
      expect(html).not.toContain(hidden.id);
      const src = html.match(/<img src="(https:[^"]+)"/)?.[1].replaceAll("&amp;", "&");
      const url = new URL(src!);
      expect(url.pathname).toContain(`/files/${shown.id}/shown.png`);
      expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
      expect(url.searchParams.get("response-content-type")).toBe("image/png");
      expect(url.searchParams.get("response-content-disposition")).toBe("inline");
      expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    }
    // The download route never serves it.
    const d = await exports.default.fetch(`http://${handle}.localhost/d/${shown.id}`, {
      redirect: "manual",
    });
    expect(d.status).toBe(404);
  });

  it("sends a page private, no-store for an image block it shows, even unsigned", async () => {
    const { handle, scope, cookie, resource } = await workspace();
    const media = await uploadImage(resource.id, cookie);
    expect((await save(resource.id, cookie, [image("a", media.id)])).status).toBe(200);
    await setResourceStatus(scope, db, resource.id, "published");
    await db.delete(files).where(eq(files.id, media.id));
    const res = await exports.default.fetch(`http://${handle}.localhost/r/my-guide`);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await res.text()).not.toContain("<img");
  });

  it("saves a block naming another resource's or an unknown image without it", async () => {
    const { scope, cookie, resource } = await workspace();
    const other = await createResource(scope, db, { title: "Other" });
    const theirs = await uploadImage(other.id, cookie);
    const mine = await uploadImage(resource.id, cookie);
    const res = await save(resource.id, cookie, [
      image("a", theirs.id),
      { ...image("b", mine.id), children: [image("c", uuidv7())] },
    ]);
    expect(res.status).toBe(200);
    expect(await blocksOf(resource.id)).toEqual([
      image("a", ""),
      { ...image("b", mine.id), children: [image("c", "")] },
    ]);
  });

  it("refuses a link, and never sends one saved before #143 to a page", async () => {
    const { handle, scope, cookie, resource } = await workspace();
    const linked: Block = {
      ...image("a", ""),
      props: { gated: false, url: LINK, alt: "A photo" },
    };
    for (const blocks of [[linked], [{ ...image("p", ""), children: [linked] }]]) {
      const res = await save(resource.id, cookie, blocks);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("Images can no longer be links.");
    }

    await db
      .update(resources)
      .set({ blocks: [linked] })
      .where(eq(resources.id, resource.id));
    await setResourceStatus(scope, db, resource.id, "published");
    for (const res of [
      await exports.default.fetch(`http://${handle}.localhost/r/my-guide`),
      await exports.default.fetch(`${APP}/resources/${resource.id}/preview`, {
        headers: { Cookie: cookie },
      }),
    ]) {
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toContain("cdn.example.com");
      expect(html).not.toContain("<img");
    }
  });

  it("keeps a dropped image 3 hours, so a save using it again brings it back", async () => {
    const { cookie, resource } = await workspace();
    const kept = await uploadImage(resource.id, cookie, "kept.png");
    const dropped = await uploadImage(resource.id, cookie, "dropped.png");
    const both = [image("a", kept.id), image("b", dropped.id)];
    expect((await save(resource.id, cookie, both)).status).toBe(200);
    expect((await save(resource.id, cookie, [image("a", kept.id)])).status).toBe(200);
    expect((await fileRow(dropped.id)).unusedSince).not.toBeNull();
    // Undo.
    expect((await save(resource.id, cookie, both)).status).toBe(200);
    expect((await fileRow(dropped.id)).unusedSince).toBeNull();

    expect((await save(resource.id, cookie, [image("a", kept.id)])).status).toBe(200);
    const fresh = await uploadImage(resource.id, cookie, "fresh.png");
    await unusedFor(dropped.id, MEDIA_UNUSED_MS + 1000);
    expect((await save(resource.id, cookie, [image("a", kept.id)])).status).toBe(200);
    expect(await fileRow(dropped.id)).toBeUndefined();
    expect(await queued(dropped.id)).toBe(true);
    // An upload never saved is stamped by the first save without it.
    expect((await fileRow(fresh.id)).unusedSince).not.toBeNull();
    expect((await fileRow(kept.id)).unusedSince).toBeNull();
    // After its 3 hours, the image a restored block names is gone: the block is saved empty.
    expect((await save(resource.id, cookie, both)).status).toBe(200);
    expect(await blocksOf(resource.id)).toEqual([image("a", kept.id), image("b", "")]);
  });

  it("refuses a stale save with 409 before touching images", async () => {
    const { cookie, resource } = await workspace();
    const media = await uploadImage(resource.id, cookie);
    expect((await save(resource.id, cookie, [image("a", media.id)])).status).toBe(200);
    const stale = await post(`/resources/${resource.id}`, cookie, {
      intent: "save-blocks",
      blocks: JSON.stringify([image("a", uuidv7())]),
      seq: "1",
    });
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain(SAVE_STALE);
    expect((await fileRow(media.id)).unusedSince).toBeNull();
  });

  it("is swept hourly once unused 3 hours, uploads never saved included", async () => {
    const { cookie, resource } = await workspace();
    const used = await uploadImage(resource.id, cookie, "used.png");
    const stamped = await uploadImage(resource.id, cookie, "stamped.png");
    const neverSaved = await uploadImage(resource.id, cookie, "never.png");
    const recent = await uploadImage(resource.id, cookie, "recent.png");
    expect((await save(resource.id, cookie, [image("a", used.id)])).status).toBe(200);
    const old = new Date(Date.now() - MEDIA_UNUSED_MS - 1000);
    await db
      .update(files)
      .set({ createdAt: old, unusedSince: null })
      .where(inArray(files.id, [used.id, neverSaved.id, recent.id]));
    await db.update(files).set({ createdAt: new Date() }).where(eq(files.id, recent.id));
    await unusedFor(stamped.id, MEDIA_UNUSED_MS + 1000);

    await sweepUploads(env, db);
    for (const gone of [stamped, neverSaved]) expect(await queued(gone.id)).toBe(true);
    for (const stays of [used, recent]) expect(await fileRow(stays.id)).toBeDefined();
  });

  it("is shown in a read-only editor", async () => {
    const { tenantId, cookie, resource } = await workspace();
    const media = await uploadImage(resource.id, cookie);
    await db.update(tenants).set({ status: "suspended" }).where(eq(tenants.id, tenantId));
    const res = await post(`/resources/${resource.id}/files`, cookie, {
      intent: "media-url",
      fileId: media.id,
    });
    expect(res.status).toBe(200);
    expect(new URL((await res.json<{ url: string }>()).url).pathname).toContain(media.id);
    expect((await startMedia(resource.id, cookie, "b.png", 10, "image/png")).status).toBe(403);
  });

  it("goes with its resource", async () => {
    const { cookie, resource } = await workspace();
    const media = await uploadImage(resource.id, cookie);
    expect((await save(resource.id, cookie, [image("a", media.id)])).status).toBe(200);
    expect((await post(`/resources/${resource.id}`, cookie, { intent: "delete" })).status).toBe(
      302,
    );
    expect(await fileRow(media.id)).toBeUndefined();
    expect(await queued(media.id)).toBe(true);
  });
});
