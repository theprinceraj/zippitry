// Uploads to and downloads from our trial bucket (SPEC §6.2, §6.3). The browser PUTs and GETs
// straight to R2 with presigned URLs; the Worker only signs, and after an upload HEADs the object
// through the TRIAL_BUCKET binding to confirm its size. It never carries the bytes.
import { AwsClient } from "aws4fetch";

import { cleanDisplayName } from "../lib/profile";
import type { Db } from "./db/client";
import { uuidv7 } from "./db/ids";
import { FILE_NAME_MAX } from "./db/schema";
import { logError } from "./log";
import { dropBundlesFor } from "./repo/bundles";
import {
  abortMultipart,
  completeMultipart,
  createMultipart,
  isUploadId,
  MULTIPART_THRESHOLD_BYTES,
  parseEtags,
  PART_SIZE_BYTES,
  type Signer,
  signPart,
} from "./multipart";
import {
  confirmTrialFile,
  DELETION_BATCH_SIZE,
  finishDeletions,
  getFile,
  listDueDeletions,
  postponeDeletions,
  queueFileDeletion,
  queueResourceFileDeletions,
  queueStaleUploads,
  queueUploadDeletion,
  reserveTrialFile,
} from "./repo/files";
import { PLATFORM_SCOPE, type Scope, scopeTenantId, type TenantScope } from "./repo/scope";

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
export const DOWNLOAD_URL_TTL_SECONDS = 5 * 60;
// How long after signing an upload may still write its object: the URL's TTL plus a wide margin,
// because R2 checks the expiry when a PUT starts and a slow one ends later. Until then a removed
// file keeps its reservation, and an unconfirmed upload is not swept.
export const UPLOAD_GRACE_MS = 60 * 60 * 1000;
// D1 allows 1,000 queries per Worker invocation (a db.batch counts as one). A deletion batch
// takes 2, a batch of stale uploads 1, so a request spends at most 5 on them, the cron 300.
export const REQUEST_BATCHES = 2;
export const CRON_BATCHES = 100;
export const DELETE_RETRY_MS = 60 * 60 * 1000;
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
export type Failure = { ok: false; status: number; error: string };
export const failure = (status: number, error: string): Failure => ({ ok: false, status, error });

export const NOT_CONFIGURED = "File uploads are not set up yet. Try again later.";
const OVER_QUOTA =
  "This file would take you past your 50 MB of trial storage. Space from removed files and failed uploads can take an hour to free up.";
const zipInTheWay = (freeAt: Date) => {
  const minutes = Math.max(1, Math.ceil((freeAt.getTime() - Date.now()) / 60_000));
  return `The “Download all” zip uses the space this file needs. It can make way in about ${minutes} ${minutes === 1 ? "minute" : "minutes"}: try again then.`;
};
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
      logError(
        "uploads: TRIAL_BUCKET_NAME, TRIAL_R2_ACCOUNT_ID, TRIAL_R2_ACCESS_KEY_ID or TRIAL_R2_SECRET_ACCESS_KEY missing: uploads and downloads are off",
      );
    }
    warned = true;
    return null;
  }
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto" });
  const base = `https://${account}.r2.cloudflarestorage.com/${bucket}/`;
  const objectUrl = (key: string) =>
    new URL(base + key.split("/").map(encodeURIComponent).join("/"));
  return { client, objectUrl };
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
  return dot >= 0 && BLOCKED_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
};

// `tenants/{tenantId}/files/{fileId}/{name}` (SPEC §6.2).
const objectKey = (scope: TenantScope, fileId: string, name: string) =>
  `tenants/${scopeTenantId(scope)}/files/${fileId}/${name}`;

// Deletes the objects of removed files that are due, then their records, releasing the bytes
// (SPEC §6.2), in at most `batches` batches; the rest waits for the next run. The object goes
// first: when R2 fails, the records stay and are tried again an hour later. Returns the number
// of batches R2 refused, and whether the last one allowed was full, so more may be due.
export async function processDueDeletions(
  env: TrialEnv,
  scope: Scope,
  db: Db,
  batches = REQUEST_BATCHES,
  now = Date.now(),
) {
  let failed = 0;
  for (let i = 0; i < batches; i++) {
    const due = await listDueDeletions(scope, db, now);
    if (due.length === 0) return { failed, behind: false };
    const ids = due.map((row) => row.id);
    try {
      await env.TRIAL_BUCKET.delete(due.map((row) => row.objectKey));
    } catch (error) {
      logError("uploads: delete failed, kept for a later run", error);
      failed++;
      await postponeDeletions(scope, db, ids, now + DELETE_RETRY_MS);
      continue;
    }
    await finishDeletions(scope, db, ids);
    if (due.length < DELETION_BATCH_SIZE) return { failed, behind: false };
  }
  return { failed, behind: true };
}

export type UploadRequest = { name: string; size: number; mime: string };
type SignedUpload =
  | { url: string; headers: Record<string, string> }
  | { uploadId: string; partSize: number };
type StartedUpload = { ok: true; fileId: string } & SignedUpload;

// How the browser sends a file of `size` bytes: one PUT, or parts above the multipart threshold.
export async function signUpload(
  signer: Signer,
  key: string,
  size: number,
  mime: string,
): Promise<SignedUpload> {
  if (size > MULTIPART_THRESHOLD_BYTES) {
    return { uploadId: await createMultipart(signer, key, mime), partSize: PART_SIZE_BYTES };
  }
  const url = signer.objectUrl(key);
  url.searchParams.set("X-Amz-Expires", String(UPLOAD_URL_TTL_SECONDS));
  const signed = await signer.client.sign(url, {
    method: "PUT",
    headers: { "Content-Length": String(size), "Content-Type": mime },
    aws: { signQuery: true, allHeaders: true },
  });
  return { url: signed.url, headers: { "Content-Type": mime } };
}

// Signs the upload, then records the file and reserves its size; null when `quota` has no room.
// In this order a failure to sign, or to create a multipart upload on R2, leaves nothing to give
// back, and a multipart upload that gets no reservation is aborted.
export async function signAndReserve(
  signer: Signer,
  scope: TenantScope,
  db: Db,
  row: Parameters<typeof reserveTrialFile>[2],
  quota: number,
  bundleOf?: string[],
): Promise<SignedUpload | null> {
  const upload = await signUpload(signer, row.objectKey, row.size, row.mime);
  let reserved;
  try {
    reserved = await reserveTrialFile(scope, db, row, quota, bundleOf);
  } finally {
    if (!reserved && "uploadId" in upload) {
      await abortMultipart(signer, row.objectKey, upload.uploadId);
    }
  }
  return reserved ? upload : null;
}

// Signs a PUT for exactly the declared size and type, then reserves that size against the quota
// and records the file as `uploading`: R2 refuses a body of another length, so the reservation is
// the most the PUT can store. The browser must send `headers` with it. Signing comes first, so a
// failure there leaves nothing to give back. With `bundleOf`, the file is the resource's bundle of
// those files, refused like a full quota unless they are its ready files and it has no bundle.
export async function startTrialUpload(
  env: TrialEnv,
  scope: TenantScope,
  db: Db,
  resourceId: string,
  storageMode: string,
  request: UploadRequest,
  bundleOf?: string[],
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
  const fileId = uuidv7();
  const key = objectKey(scope, fileId, name);
  const mime = MIME_PATTERN.test(request.mime)
    ? request.mime.toLowerCase()
    : "application/octet-stream";
  // Space from uploads abandoned or files removed earlier may be free by now. The workspace's own
  // are queued here, so another's backlog in the daily sweep cannot keep them reserved.
  await queueStaleUploads(scope, db, Date.now(), UPLOAD_GRACE_MS);
  const { behind } = await processDueDeletions(env, scope, db);
  const values = { id: fileId, resourceId, objectKey: key, name, size: request.size, mime };
  const reserve = () => signAndReserve(signer, scope, db, values, TRIAL_QUOTA_BYTES, bundleOf);
  let upload = await reserve();
  // A creator's files come before "Download all" zips (SPEC §6.2). Not while earlier deletions
  // are still waiting: the zips' space would not be free in this request.
  if (!upload && !bundleOf && !behind) {
    const room = await dropBundlesFor(scope, db, request.size, TRIAL_QUOTA_BYTES, UPLOAD_GRACE_MS);
    if (room instanceof Date) return failure(413, zipInTheWay(room));
    if (room) {
      await processDueDeletions(env, scope, db);
      upload = await reserve();
    }
  }
  return upload ? { ok: true, fileId, ...upload } : failure(413, OVER_QUOTA);
}

type FileRow = NonNullable<Awaited<ReturnType<typeof getFile>>>;
const publicFile = (row: FileRow) => ({ id: row.id, name: row.name, size: row.size });

// Signs the PUT of one part of a multipart upload, asked for just before the part is sent so a
// slow upload does not outlive its URLs. The key comes from the file's row, never the browser.
export async function signTrialPart(
  env: TrialEnv,
  scope: TenantScope,
  db: Db,
  resourceId: string,
  fileId: string,
  uploadId: string,
  partNumber: number,
): Promise<{ ok: true; url: string } | Failure> {
  const file = await getFile(scope, db, fileId);
  if (!file || file.resourceId !== resourceId || file.status !== "uploading") {
    return failure(404, "This upload no longer exists.");
  }
  if (file.size <= MULTIPART_THRESHOLD_BYTES || !isUploadId(uploadId)) {
    return failure(400, "This file is not uploaded in parts.");
  }
  const signer = trialSigner(env);
  if (!signer) return failure(503, NOT_CONFIGURED);
  const url = await signPart(signer, file.objectKey, uploadId, file.size, partNumber);
  return url ? { ok: true, url } : failure(400, "This file has no such part.");
}

// After the browser's PUT, or its parts, which are joined first: a HEAD gives the real size, which
// replaces the reservation. An object past the quota is removed like any other file (SPEC §6.2).
export async function completeTrialUpload(
  env: TrialEnv,
  scope: TenantScope,
  db: Db,
  resourceId: string,
  fileId: string,
  parts?: { uploadId: string; etags: string },
): Promise<{ ok: true; file: ReturnType<typeof publicFile> } | Failure> {
  const file = await getFile(scope, db, fileId);
  if (!file || file.resourceId !== resourceId) return failure(404, "This upload no longer exists.");
  if (file.status === "ready") return { ok: true, file: publicFile(file) };
  let joined;
  if (parts) {
    const etags = parseEtags(parts.etags, file.size);
    if (file.size <= MULTIPART_THRESHOLD_BYTES || !isUploadId(parts.uploadId) || !etags) {
      return failure(400, "The list of uploaded parts is not valid. Try uploading the file again.");
    }
    const signer = trialSigner(env);
    if (!signer) return failure(503, NOT_CONFIGURED);
    joined = await completeMultipart(signer, file.objectKey, parts.uploadId, etags);
    if (joined === "retry") return failure(502, "Storage is not answering. Try again in a minute.");
  }
  // Also after a failed join: the object is there when another request joined the parts.
  const head = await env.TRIAL_BUCKET.head(file.objectKey);
  if (!head) {
    const current = await getFile(scope, db, fileId);
    if (current?.status === "ready") return { ok: true, file: publicFile(current) };
    if (joined === "failed") {
      return failure(409, "Storage could not put the file together. Try uploading it again.");
    }
    // Joined, but not there: another request may still be joining them, so a retry can succeed.
    const status = joined ? 502 : 409;
    return failure(status, "The file did not reach storage. Try uploading it again.");
  }
  const ready = await confirmTrialFile(
    scope,
    db,
    file,
    head.size,
    TRIAL_QUOTA_BYTES,
    UPLOAD_GRACE_MS,
  );
  if (ready) return { ok: true, file: publicFile(ready) };
  // Still uploading: its real size has no room. The declared size stays reserved until it is gone.
  if ((await queueUploadDeletion(scope, db, fileId, UPLOAD_GRACE_MS)) > 0) {
    return failure(413, OVER_QUOTA);
  }
  // A racing confirm or remove got there first. A confirmed file is a success here too: the
  // browser retries a complete whose answer it lost, and removes the file when that fails.
  const current = await getFile(scope, db, fileId);
  if (current?.status === "ready") return { ok: true, file: publicFile(current) };
  // Joining the parts may have written the object after the remove deleted it, so nothing would
  // point to it.
  if (parts && !current) await env.TRIAL_BUCKET.delete(file.objectKey);
  return failure(409, "This upload changed meanwhile. Reload to see your files.");
}

// `attachment` with the file's name (RFC 6266): a plain ASCII fallback, then the exact name in
// RFC 5987 form. Quotes, line breaks and anything else outside the safe set are replaced or
// percent-encoded, so a name cannot end the value or start another header.
export function attachmentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// A presigned GET of a trial file, or null when signing is not configured. The stored type is the
// uploader's choice, so R2 is told to answer with a neutral one and as an attachment: nothing a
// creator uploads opens as a page. The caller decides whether the visitor may have the file.
export async function trialDownloadUrl(
  env: TrialEnv,
  file: { objectKey: string; name: string },
): Promise<string | null> {
  const signer = trialSigner(env);
  if (!signer) return null;
  const url = signer.objectUrl(file.objectKey);
  url.searchParams.set("X-Amz-Expires", String(DOWNLOAD_URL_TTL_SECONDS));
  url.searchParams.set("response-content-disposition", attachmentDisposition(file.name));
  url.searchParams.set("response-content-type", "application/octet-stream");
  const signed = await signer.client.sign(url, { method: "GET", aws: { signQuery: true } });
  // URLSearchParams writes a space as "+", which S3 APIs may read literally; a real plus is %2B.
  return signed.url.replaceAll("+", "%20");
}

// Cancels an upload or removes an uploaded file. It leaves the list at once; its object and its
// quota share go once the upload URL can no longer write it, which may be now. `uploadId` is given
// for an unfinished multipart upload, whose parts are dropped.
export async function removeTrialFile(
  env: TrialEnv,
  scope: TenantScope,
  db: Db,
  resourceId: string,
  fileId: string,
  uploadId?: string,
): Promise<{ ok: true } | Failure> {
  const file = await getFile(scope, db, fileId);
  if (!file || file.resourceId !== resourceId) return failure(404, "This file no longer exists.");
  if (uploadId && isUploadId(uploadId) && file.status === "uploading") {
    const signer = trialSigner(env);
    if (signer) await abortMultipart(signer, file.objectKey, uploadId);
  }
  await queueFileDeletion(scope, db, fileId, UPLOAD_GRACE_MS);
  await processDueDeletions(env, scope, db);
  return { ok: true };
}

// Before a resource is deleted: its files go too (the foreign key would refuse otherwise).
export async function removeResourceFiles(
  env: TrialEnv,
  scope: TenantScope,
  db: Db,
  resourceId: string,
) {
  await queueResourceFileDeletions(scope, db, resourceId, UPLOAD_GRACE_MS);
  await processDueDeletions(env, scope, db);
}

// The daily sweep (workers/app.ts, SPEC §6.2): carries out due deletions, then queues uploads never
// confirmed or removed (a closed tab), whose objects go on the next run or the workspace's next
// upload. At most `batches` batches of each, deletions first, so a backlog of one cannot hold up
// the other; a queue that used up its batches is logged. Throws when R2 refused any, so the cron run shows as failed.
export async function sweepStaleTrialUploads(
  env: TrialEnv,
  db: Db,
  now = Date.now(),
  batches = CRON_BATCHES,
) {
  const { failed, behind } = await processDueDeletions(env, PLATFORM_SCOPE, db, batches, now);
  if (behind) logError("uploads: sweep is behind", undefined, { queue: "due deletions", batches });
  let queued = DELETION_BATCH_SIZE;
  for (let i = 0; i < batches && queued >= DELETION_BATCH_SIZE; i++) {
    queued = await queueStaleUploads(PLATFORM_SCOPE, db, now, UPLOAD_GRACE_MS);
  }
  if (queued >= DELETION_BATCH_SIZE) {
    logError("uploads: sweep is behind", undefined, { queue: "stale uploads", batches });
  }
  if (failed > 0) throw new Error(`uploads: ${failed} deletion batches failed`);
}
