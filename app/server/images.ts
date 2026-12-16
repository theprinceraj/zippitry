// Avatars and cover images on our IMAGES_BUCKET, served at /_img/:key (SPEC §6.3).
// These are the only creator bytes the Worker carries, so the size cap is enforced here.

import type { Site } from "~/lib/site";

import { getDb } from "./db/client";
import { logError } from "./log";
import { tenantScope } from "./repo/scope";
import { getTenant } from "./repo/tenants";

export const IMAGE_MAX_BYTES = 1024 * 1024;

// A form carrying one image plus multipart overhead; anything bigger is refused unread.
const IMAGE_FORM_MAX_BYTES = IMAGE_MAX_BYTES + 64 * 1024;

// True when a POST to a page with an image upload must be refused before its body is read:
// a body without a length could be any size.
export function imageFormTooLarge(request: Request): boolean {
  const length = request.headers.get("Content-Length");
  return (
    length === null || !Number.isFinite(Number(length)) || Number(length) > IMAGE_FORM_MAX_BYTES
  );
}

export type ImageKind = "avatar" | "cover";

const TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
} as const;
type Ext = keyof typeof TYPES;
const isExt = (ext: string | undefined): ext is Ext => !!ext && Object.hasOwn(TYPES, ext);

// `tenants/{tenantId}/{kind}/{32 hex}.{ext}`; /_img serves nothing else, so no other path
// (`..`, percent-escapes, another prefix) can reach the bucket.
const KEY_PATTERN =
  /^tenants\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(?:avatar|cover)\/[0-9a-f]{32}\.(png|jpg|webp)$/;

export const isImageKey = (key: string) => KEY_PATTERN.test(key);

// The type is read from the file's first bytes; its name and declared type are ignored.
function sniff(bytes: Uint8Array): Ext | null {
  const at = (offset: number, ...expected: number[]) =>
    expected.every((b, i) => bytes[offset + i] === b);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
  if (at(0, 0xff, 0xd8, 0xff)) return "jpg";
  // "RIFF" <size> "WEBP"
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "webp";
  return null;
}

export type StoreImageResult = { ok: true; key: string } | { ok: false; error: string };

// Checks and stores an uploaded image under a new random key. The caller saves the key and
// deletes the previous object (deleteImage) only once that save succeeded.
export async function storeImage(
  env: Pick<Env, "IMAGES_BUCKET">,
  tenantId: string,
  kind: ImageKind,
  file: File,
): Promise<StoreImageResult> {
  if (file.size === 0) return { ok: false, error: "Choose an image to upload." };
  if (file.size > IMAGE_MAX_BYTES) return { ok: false, error: "Use an image of at most 1 MB." };
  const bytes = new Uint8Array(await file.arrayBuffer());
  const ext = sniff(bytes);
  if (!ext) return { ok: false, error: "Use a PNG, JPEG or WebP image." };

  const random = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const key = `tenants/${tenantId}/${kind}/${random}.${ext}`;
  if (!isImageKey(key)) throw new Error("storeImage: tenant id is not a UUID");
  await env.IMAGES_BUCKET.put(key, bytes, { httpMetadata: { contentType: TYPES[ext] } });
  return { ok: true, key };
}

// Best effort: an orphaned object costs storage, not correctness, so a failure is logged.
export async function deleteImage(env: Pick<Env, "IMAGES_BUCKET">, key: string) {
  try {
    await env.IMAGES_BUCKET.delete(key);
  } catch (error) {
    logError("images: delete failed", error);
  }
}

// GET /_img/:key on every host. Keys are never reused, so responses are immutable. On a creator
// host only that workspace's own keys are served, and none while it is suspended or deleted; the
// refusal carries no Cache-Control, so nothing keeps it (or an image served earlier, once the
// workspace is refused) past the immutable lifetime of a response already sent.
export async function serveImage(
  request: Request,
  env: Pick<Env, "IMAGES_BUCKET" | "DB" | "KV">,
  site: Site,
) {
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
  }
  // The raw path, not decoded: a key with escapes or dot segments fails the pattern.
  const key = new URL(request.url).pathname.slice("/_img/".length);
  const [, tenantId, ext] = KEY_PATTERN.exec(key) ?? [];
  if (!isExt(ext)) return new Response("Not Found", { status: 404 });

  if (site.kind === "creator") {
    // By the key's workspace, not the host's handle: a flood of made-up subdomains would add a
    // handle cache entry to KV for each one (SPEC §4).
    const tenant = await getTenant(tenantScope(tenantId), { db: getDb(env.DB), kv: env.KV });
    if (!tenant || tenant.status === "deleted" || tenant.handle !== site.handle) {
      return new Response("Not Found", { status: 404 });
    }
    if (tenant.status === "suspended") return new Response("Unavailable", { status: 451 });
  }

  // Only If-None-Match: an If-Match or If-Unmodified-Since that failed would otherwise come back
  // bodiless and be answered as a 304 instead of a 412.
  const conditions = new Headers();
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch) conditions.set("If-None-Match", ifNoneMatch);
  const object = await env.IMAGES_BUCKET.get(key, { onlyIf: conditions });
  if (!object) return new Response("Not Found", { status: 404 });
  const headers = new Headers({
    "Content-Type": TYPES[ext],
    "Cache-Control": "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    // An image opened directly can run nothing, even if a browser ignored nosniff.
    "Content-Security-Policy": "default-src 'none'; sandbox",
    ETag: object.httpEtag,
  });
  // A failed precondition (If-None-Match matched) returns the object without a body.
  if (!("body" in object)) return new Response(null, { status: 304, headers });
  return new Response(object.body, { headers });
}
