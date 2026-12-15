// Uploads to our trial bucket (SPEC §6.2, §6.3). The browser PUTs straight to R2 with a presigned
// URL; the Worker only signs, then HEADs the object through the TRIAL_BUCKET binding to confirm
// its size. It never carries the bytes.
import { AwsClient } from "aws4fetch";

import { cleanDisplayName } from "../lib/profile";
import type { Db } from "./db/client";
import { uuidv7 } from "./db/ids";
import { FILE_NAME_MAX } from "./db/schema";
import {
  createFile,
  deleteFile,
  deleteResourceFiles,
  getFile,
  markFileReady,
  releaseTrialBytes,
  reserveTrialBytes,
  sweepStaleUploads,
} from "./repo/files";
import { PLATFORM_SCOPE, scopeTenantId, type TenantScope } from "./repo/scope";

declare global {
  namespace Cloudflare {
    interface Env {
      // Workers secrets (.dev.vars locally): an R2 API token's S3 keys for the trial bucket, and
      // the Cloudflare account that holds it. Not in wrangler.jsonc, so not generated.
      TRIAL_R2_ACCOUNT_ID?: string;
      TRIAL_R2_ACCESS_KEY_ID?: string;
      TRIAL_R2_SECRET_ACCESS_KEY?: string;
    }
  }
}

export const TRIAL_QUOTA_BYTES = 50 * 1024 * 1024;
export const UPLOAD_URL_TTL_SECONDS = 5 * 60;
// The daily sweep removes uploads still unconfirmed this long after signing: well past the URL's
// TTL, so a slow PUT that started in time can still finish and be confirmed.
export const STALE_UPLOAD_MS = 60 * 60 * 1000;
const SWEEP_BATCH_SIZE = 100;
// A bare `type/subtype`: it is signed as the PUT's Content-Type, so it must be a valid header value.
const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i;
// Executable files are refused by default (SPEC §10), by extension.
const BLOCKED_EXTENSIONS = new Set([
  "apk",
  "app",
  "appx",
  "bat",
  "cmd",
  "com",
  "cpl",
  "dll",
  "dmg",
  "exe",
  "hta",
  "iso",
  "jar",
  "js",
  "jse",
  "lnk",
  "msi",
  "msix",
  "msp",
  "pif",
  "ps1",
  "reg",
  "scf",
  "scr",
  "sh",
  "vbe",
  "vbs",
  "vhd",
  "wsf",
]);

type TrialEnv = {
  TRIAL_BUCKET: R2Bucket;
  TRIAL_BUCKET_NAME?: string;
  TRIAL_R2_ACCOUNT_ID?: string;
  TRIAL_R2_ACCESS_KEY_ID?: string;
  TRIAL_R2_SECRET_ACCESS_KEY?: string;
};
type Failure = { ok: false; status: number; error: string };
const failure = (status: number, error: string): Failure => ({ ok: false, status, error });

export const NOT_CONFIGURED = "File uploads are not set up yet. Try again later.";
let warned = false;

// Fails closed: without the bucket name, account and both keys nothing is signed (logged once).
function trialSigner(env: TrialEnv) {
  const {
    TRIAL_BUCKET_NAME: bucket,
    TRIAL_R2_ACCOUNT_ID: account,
    TRIAL_R2_ACCESS_KEY_ID: accessKeyId,
    TRIAL_R2_SECRET_ACCESS_KEY: secretAccessKey,
  } = env;
  if (!bucket || !account || !accessKeyId || !secretAccessKey) {
    if (!warned) {
      console.error(
        "uploads: TRIAL_BUCKET_NAME, TRIAL_R2_ACCOUNT_ID, TRIAL_R2_ACCESS_KEY_ID or TRIAL_R2_SECRET_ACCESS_KEY missing: uploads are off",
      );
    }
    warned = true;
    return null;
  }
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto" });
  return { client, base: `https://${account}.r2.cloudflarestorage.com/${bucket}/` };
}

// A file name as stored and used in its key: invisible characters removed, path separators
// replaced, trailing dots and spaces dropped (Windows drops them too, so `a.exe.` would open as
// `a.exe`), trimmed. Null when nothing usable is left.
export function cleanFileName(name: string): string | null {
  const cleaned = cleanDisplayName(name.replace(/[/\\]/g, "_")).replace(/[. ]+$/, "");
  if (!cleaned || cleaned.length > FILE_NAME_MAX) {
    return null;
  }
  return cleaned;
}

const isBlocked = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 && BLOCKED_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
};

// `tenants/{tenantId}/files/{fileId}/{name}` (SPEC §6.2).
const objectKey = (scope: TenantScope, fileId: string, name: string) =>
  `tenants/${scopeTenantId(scope)}/files/${fileId}/${name}`;

// Best effort: an orphaned object costs storage, not correctness.
async function deleteObject(env: TrialEnv, key: string) {
  try {
    await env.TRIAL_BUCKET.delete(key);
  } catch (error) {
    console.error("uploads: delete failed", error);
  }
}

export type UploadRequest = { name: string; size: number; mime: string };
type StartedUpload = { ok: true; fileId: string; url: string; headers: Record<string, string> };

// Reserves the declared size against the quota, records the file as `uploading` and signs a PUT
// for exactly that size and type: R2 refuses a body of another length, so the reservation is the
// most the PUT can store. The browser must send `headers` with it.
export async function startTrialUpload(
  env: TrialEnv,
  scope: TenantScope,
  db: Db,
  resourceId: string,
  storageMode: string,
  request: UploadRequest,
): Promise<StartedUpload | Failure> {
  if (storageMode !== "trial") {
    return failure(
      409,
      "Your files now go to your own Cloudflare storage, which cannot take uploads yet.",
    );
  }
  const name = cleanFileName(request.name);
  if (!name) return failure(400, `Use a file name of 1 to ${FILE_NAME_MAX} characters.`);
  if (isBlocked(name)) return failure(400, "Executable files cannot be uploaded.");
  if (!Number.isSafeInteger(request.size) || request.size <= 0) {
    return failure(400, "Choose a file that is not empty.");
  }
  if (request.size > TRIAL_QUOTA_BYTES) {
    return failure(413, "Trial storage holds 50 MB. Use a smaller file.");
  }
  const signer = trialSigner(env);
  if (!signer) return failure(503, NOT_CONFIGURED);
  if (!(await reserveTrialBytes(scope, db, request.size, TRIAL_QUOTA_BYTES))) {
    return failure(413, "This file would take you past your 50 MB of trial storage.");
  }

  const fileId = uuidv7();
  const key = objectKey(scope, fileId, name);
  const mime = MIME_PATTERN.test(request.mime)
    ? request.mime.toLowerCase()
    : "application/octet-stream";
  try {
    await createFile(scope, db, {
      id: fileId,
      resourceId,
      location: "trial",
      objectKey: key,
      name,
      size: request.size,
      mime,
    });
    const url = new URL(signer.base + key.split("/").map(encodeURIComponent).join("/"));
    url.searchParams.set("X-Amz-Expires", String(UPLOAD_URL_TTL_SECONDS));
    const signed = await signer.client.sign(url, {
      method: "PUT",
      headers: { "Content-Length": String(request.size), "Content-Type": mime },
      aws: { signQuery: true, allHeaders: true },
    });
    return { ok: true, fileId, url: signed.url, headers: { "Content-Type": mime } };
  } catch (error) {
    await deleteFile(scope, db, fileId);
    await releaseTrialBytes(scope, db, request.size);
    throw error;
  }
}

type FileRow = NonNullable<Awaited<ReturnType<typeof getFile>>>;
const publicFile = (row: FileRow) => ({ id: row.id, name: row.name, size: row.size });

// After the browser's PUT: a HEAD gives the real size, which replaces the reservation. An object
// past the quota is deleted with its row (SPEC §6.2).
export async function completeTrialUpload(
  env: TrialEnv,
  scope: TenantScope,
  db: Db,
  resourceId: string,
  fileId: string,
): Promise<{ ok: true; file: ReturnType<typeof publicFile> } | Failure> {
  const file = await getFile(scope, db, fileId);
  if (!file || file.resourceId !== resourceId) return failure(404, "This upload no longer exists.");
  if (file.status === "ready") return { ok: true, file: publicFile(file) };
  const head = await env.TRIAL_BUCKET.head(file.objectKey);
  if (!head) return failure(409, "The file did not reach storage. Try uploading it again.");
  // Only the first confirm moves the row to ready, so the quota is adjusted once.
  const ready = await markFileReady(scope, db, fileId, head.size);
  // A racing confirm or remove got there first.
  if (!ready) return failure(409, "This upload changed meanwhile. Reload to see your files.");
  const extra = head.size - file.size;
  if (extra < 0) await releaseTrialBytes(scope, db, -extra);
  if (extra > 0 && !(await reserveTrialBytes(scope, db, extra, TRIAL_QUOTA_BYTES))) {
    await deleteFile(scope, db, fileId);
    await deleteObject(env, file.objectKey);
    await releaseTrialBytes(scope, db, file.size);
    return failure(413, "This file would take you past your 50 MB of trial storage.");
  }
  return { ok: true, file: publicFile(ready) };
}

// Cancels an upload or removes an uploaded file: row, object and its quota share.
export async function removeTrialFile(
  env: TrialEnv,
  scope: TenantScope,
  db: Db,
  resourceId: string,
  fileId: string,
): Promise<{ ok: true } | Failure> {
  const file = await getFile(scope, db, fileId);
  if (!file || file.resourceId !== resourceId) return failure(404, "This file no longer exists.");
  const row = await deleteFile(scope, db, fileId);
  // A racing remove already gave the bytes back.
  if (!row) return { ok: true };
  await deleteObject(env, row.objectKey);
  await releaseTrialBytes(scope, db, row.size);
  return { ok: true };
}

// Before a resource is deleted: its files go too (the foreign key would refuse otherwise).
export async function removeResourceFiles(
  env: TrialEnv,
  scope: TenantScope,
  db: Db,
  resourceId: string,
) {
  const rows = await deleteResourceFiles(scope, db, resourceId);
  for (const row of rows) await deleteObject(env, row.objectKey);
  const bytes = rows.reduce((sum, row) => sum + (row.location === "trial" ? row.size : 0), 0);
  if (bytes > 0) await releaseTrialBytes(scope, db, bytes);
}

// The daily sweep (workers/app.ts, SPEC §6.2): uploads never confirmed or removed (a closed tab)
// give their reservation back, and any object they left is deleted. Batches until one is short.
export async function sweepStaleTrialUploads(env: TrialEnv, db: Db, now = Date.now()) {
  const cutoff = new Date(now - STALE_UPLOAD_MS);
  let rows;
  do {
    rows = await sweepStaleUploads(PLATFORM_SCOPE, db, cutoff, SWEEP_BATCH_SIZE);
    for (const row of rows) await deleteObject(env, row.objectKey);
  } while (rows.length >= SWEEP_BATCH_SIZE);
}
