import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/client";
import { tenants, users } from "~/server/db/schema";
import { IMAGE_MAX_BYTES, isImageKey, storeImage } from "~/server/images";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const APP = "http://app.localhost";

// The first bytes each format starts with, padded to `size`.
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const WEBP = [0x52, 0x49, 0x46, 0x46, 1, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];
function image(magic: number[], size = 256, name = "a.png", type = "image/png") {
  const bytes = new Uint8Array(size);
  bytes.set(magic);
  return new File([bytes], name, { type });
}

async function workspace(handle: string, status: "active" | "suspended" = "active") {
  const [user] = await db.insert(users).values({ name: handle }).returning();
  const tenant = await createTenant(ctx, {
    ownerUserId: user.id,
    handle,
    displayName: `Name ${handle}`,
    status,
  });
  const cookie = (await startSession(db, user.id)).split(";")[0];
  return { tenant, cookie };
}

const avatarKeyOf = async (id: string) =>
  (await db.select().from(tenants).where(eq(tenants.id, id)))[0].avatarKey;

function post(cookie: string, fields: Record<string, string | File>) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  return exports.default.fetch(`${APP}/settings`, {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: cookie },
    body,
  });
}

const upload = (cookie: string, file: File) => post(cookie, { intent: "avatar", avatar: file });

describe("storeImage", () => {
  const tenantId = "01890000-0000-7000-8000-000000000000";

  it("stores png, jpeg and webp under tenants/{id}/{kind}/ with the sniffed type", async () => {
    for (const [magic, ext, type] of [
      [PNG, "png", "image/png"],
      [JPEG, "jpg", "image/jpeg"],
      [WEBP, "webp", "image/webp"],
    ] as const) {
      // The declared type and name are wrong on purpose: the bytes decide.
      const result = await storeImage(
        env,
        tenantId,
        "cover",
        image(magic, 64, "x.gif", "text/plain"),
      );
      if (!result.ok) throw new Error(result.error);
      expect(result.key).toMatch(new RegExp(`^tenants/${tenantId}/cover/[0-9a-f]{32}\\.${ext}$`));
      expect(isImageKey(result.key)).toBe(true);
      const object = await env.IMAGES_BUCKET.get(result.key);
      expect(object?.httpMetadata?.contentType).toBe(type);
      expect(object?.size).toBe(64);
    }
  });

  it("refuses empty, oversize and non-image files", async () => {
    const cases = [
      [new File([], "a.png", { type: "image/png" }), "Choose an image to upload."],
      [image(PNG, IMAGE_MAX_BYTES + 1), "Use an image of at most 1 MB."],
      // A GIF and an SVG named and typed as PNG.
      [image([0x47, 0x49, 0x46, 0x38]), "Use a PNG, JPEG or WebP image."],
      [
        new File(["<svg onload=alert(1)>"], "a.png", { type: "image/png" }),
        "Use a PNG, JPEG or WebP image.",
      ],
    ] as const;
    for (const [file, error] of cases) {
      expect(await storeImage(env, tenantId, "avatar", file)).toEqual({ ok: false, error });
    }
    expect(await storeImage(env, tenantId, "avatar", image(PNG, IMAGE_MAX_BYTES))).toMatchObject({
      ok: true,
    });
  });
});

describe("/settings avatar", () => {
  it("uploads, shows, replaces (deleting the old object) and removes the avatar", async () => {
    const { tenant, cookie } = await workspace("avatar-flow");
    const first = await upload(cookie, image(JPEG, 512, "me.jpg", "image/jpeg"));
    expect(first.status).toBe(200);
    const firstKey = await avatarKeyOf(tenant.id);
    expect(firstKey).toMatch(new RegExp(`^tenants/${tenant.id}/avatar/[0-9a-f]{32}\\.jpg$`));
    expect(await env.IMAGES_BUCKET.head(firstKey!)).not.toBeNull();
    const page = await (
      await exports.default.fetch(`${APP}/settings`, { headers: { Cookie: cookie } })
    ).text();
    expect(page).toContain(`src="/_img/${firstKey}"`);
    expect(page).toContain("Remove avatar");

    await upload(cookie, image(WEBP));
    const secondKey = await avatarKeyOf(tenant.id);
    expect(secondKey).toMatch(/\.webp$/);
    expect(await env.IMAGES_BUCKET.head(secondKey!)).not.toBeNull();
    expect(await env.IMAGES_BUCKET.head(firstKey!)).toBeNull();

    expect((await post(cookie, { intent: "remove-avatar" })).status).toBe(200);
    expect(await avatarKeyOf(tenant.id)).toBeNull();
    expect(await env.IMAGES_BUCKET.head(secondKey!)).toBeNull();
  });

  it("refuses a disguised file or an oversize one and keeps the current avatar", async () => {
    const { tenant, cookie } = await workspace("avatar-refuse");
    await upload(cookie, image(PNG));
    const key = await avatarKeyOf(tenant.id);

    const disguised = await upload(cookie, new File(["%PDF-1.7"], "me.png", { type: "image/png" }));
    expect(disguised.status).toBe(400);
    expect(await disguised.text()).toContain("Use a PNG, JPEG or WebP image.");
    // Over 1 MB but under the body limit: the file size check catches it.
    const oversize = await upload(cookie, image(PNG, IMAGE_MAX_BYTES + 1));
    expect(oversize.status).toBe(400);
    expect(await oversize.text()).toContain("at most 1 MB");
    // Far over: refused on Content-Length before the body is read.
    const huge = await upload(cookie, image(PNG, 2 * IMAGE_MAX_BYTES));
    expect(huge.status).toBe(413);

    expect(await avatarKeyOf(tenant.id)).toBe(key);
    expect(await env.IMAGES_BUCKET.head(key!)).not.toBeNull();
  });

  it("is refused for a suspended workspace", async () => {
    const { tenant, cookie } = await workspace("avatar-suspended", "suspended");
    const res = await upload(cookie, image(PNG));
    expect(res.status).toBe(403);
    expect(await avatarKeyOf(tenant.id)).toBeNull();
    const listed = await env.IMAGES_BUCKET.list({ prefix: `tenants/${tenant.id}/` });
    expect(listed.objects).toHaveLength(0);
  });
});

describe("/_img/:key", () => {
  it("serves on every host with immutable cache headers, nosniff and an ETag", async () => {
    const { tenant, cookie } = await workspace("img-serve");
    await upload(cookie, image(PNG, 300));
    const key = (await avatarKeyOf(tenant.id))!;
    for (const host of [
      "http://img-serve.localhost",
      APP,
      "http://localhost",
      "http://x.workers.dev",
    ]) {
      const res = await exports.default.fetch(`${host}/_img/${key}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("image/png");
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Content-Security-Policy")).toBe(
        "default-src 'none'; sandbox, frame-ancestors 'none'",
      );
      expect(res.headers.get("ETag")).toMatch(/^".+"$/);
      expect(res.headers.get("Set-Cookie")).toBeNull();
      expect((await res.arrayBuffer()).byteLength).toBe(300);
    }

    const etag = (await exports.default.fetch(`${APP}/_img/${key}`)).headers.get("ETag")!;
    const cached = await exports.default.fetch(`${APP}/_img/${key}`, {
      headers: { "If-None-Match": etag },
    });
    expect(cached.status).toBe(304);
    expect(cached.headers.get("ETag")).toBe(etag);

    // Other preconditions are ignored rather than turned into a 304.
    const ifMatch = await exports.default.fetch(`${APP}/_img/${key}`, {
      headers: { "If-Match": '"not-this-one"' },
    });
    expect(ifMatch.status).toBe(200);
    expect((await ifMatch.arrayBuffer()).byteLength).toBe(300);
  });

  it("is GET only and 404s on missing keys", async () => {
    const { tenant, cookie } = await workspace("img-methods");
    await upload(cookie, image(PNG));
    const key = (await avatarKeyOf(tenant.id))!;
    const res = await exports.default.fetch(`${APP}/_img/${key}`, { method: "POST" });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET");
    const missing = key.replace(/[0-9a-f]{32}/, "0".repeat(32));
    expect((await exports.default.fetch(`${APP}/_img/${missing}`)).status).toBe(404);
  });

  it("serves nothing outside the stored key pattern", async () => {
    const id = "01890000-0000-7000-8000-000000000001";
    const hex = "a".repeat(32);
    // Objects that exist in the bucket but are not avatar or cover keys.
    for (const key of [
      "secret.png",
      `tenants/${id}/files/${hex}.png`,
      `tenants/${id}/avatar/${hex}.svg`,
    ]) {
      await env.IMAGES_BUCKET.put(key, "x");
    }
    await env.IMAGES_BUCKET.put(`tenants/${id}/avatar/${hex}.png`, "x");
    for (const path of [
      "secret.png",
      `tenants/${id}/files/${hex}.png`,
      `tenants/${id}/avatar/${hex}.svg`,
      `tenants/${id}/avatar/${hex}.png/`,
      `tenants/${id}/avatar/..%2F..%2F..%2Fsecret.png`,
      `tenants/${id}/avatar/%2e%2e/${hex}.png`,
      `tenants%2F${id}%2Favatar%2F${hex}.png`,
    ]) {
      const res = await exports.default.fetch(`${APP}/_img/${path}`);
      expect({ path, status: res.status }).toEqual({ path, status: 404 });
    }
    // Dot segments are resolved by URL parsing, so they never reach the bucket either.
    const traversal = await exports.default.fetch(`${APP}/_img/tenants/../../secret.png`);
    expect(traversal.status).toBe(404);
    expect(traversal.headers.get("Cache-Control")).toBeNull();
    // The well-formed key is served.
    expect(
      (await exports.default.fetch(`${APP}/_img/tenants/${id}/avatar/${hex}.png`)).status,
    ).toBe(200);
  });
});

async function avatarOf(handle: string) {
  const { tenant, cookie } = await workspace(handle);
  await upload(cookie, image(PNG, 300));
  return { tenant, key: (await avatarKeyOf(tenant.id))! };
}
const fetchOn = (handle: string, key: string) =>
  exports.default.fetch(`http://${handle}.localhost/_img/${key}`);

describe("/_img/:key on creator hosts", () => {
  it("serves the host's own keys and 404s another workspace's, uncached", async () => {
    const alice = await avatarOf("img-alice");
    const bob = await avatarOf("img-bob");
    expect((await fetchOn("img-alice", alice.key)).status).toBe(200);
    const res = await fetchOn("img-alice", bob.key);
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBeNull();
    // The dashboard still serves any key, so the owner's avatar and cover show there.
    expect((await exports.default.fetch(`${APP}/_img/${bob.key}`)).status).toBe(200);
  });

  it("404s on an unknown host without caching its handle", async () => {
    const { key } = await avatarOf("img-known");
    expect((await fetchOn("img-unknown", key)).status).toBe(404);
    const nobodys = key.replace(/[0-9a-f]{8}-/, "00000000-");
    expect((await fetchOn("img-unknown", nobodys)).status).toBe(404);
    expect(await env.KV.get("tenant-by-handle:img-unknown")).toBeNull();
  });

  it("refuses a suspended or deleted workspace's images, uncached", async () => {
    const suspended = await avatarOf("img-gone-s");
    const deleted = await avatarOf("img-gone-d");
    expect((await fetchOn("img-gone-s", suspended.key)).status).toBe(200);
    expect((await fetchOn("img-gone-d", deleted.key)).status).toBe(200);
    await db
      .update(tenants)
      .set({ status: "suspended" })
      .where(eq(tenants.id, suspended.tenant.id));
    await db.update(tenants).set({ status: "deleted" }).where(eq(tenants.id, deleted.tenant.id));

    const s = await fetchOn("img-gone-s", suspended.key);
    expect(s.status).toBe(451);
    const d = await fetchOn("img-gone-d", deleted.key);
    expect(d.status).toBe(404);
    for (const res of [s, d]) {
      expect(res.headers.get("Cache-Control")).toBeNull();
      expect(res.headers.get("ETag")).toBeNull();
    }
  });
});
