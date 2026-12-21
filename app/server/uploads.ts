// Uploads to and downloads from the trial bucket or the creator's own (SPEC §6.2, §6.3). The
// browser PUTs and GETs straight to R2 with presigned URLs; the Worker only signs, and after an
// upload HEADs the object to confirm its size. It never carries the bytes. Which bucket is
// decided in file-store.ts, by the file's `location`.
import { cleanDisplayName } from "../lib/profile";
import type { Db } from "./db/client";
import { uuidv7 } from "./db/ids";
import { FILE_NAME_MAX, type FileLocation } from "./db/schema";
import { type FileStore, objectKey, openStore, type StoreEnv, trialStore } from "./file-store";
import { logError } from "./log";
import { dropBundlesFor } from "./repo/bundles";
import {
  abortMultipart,
  completeMultipart,
  createMultipart,
  MULTIPART_THRESHOLD_BYTES,
  parseEtags,
  PART_SIZE_BYTES,
  type Signer,
  signPart,
  StorageError,
} from "./multipart";
import {
  confirmFile,
  DELETION_BATCH_SIZE,
  finishDeletions,
  getFile,
  listByoDeletionTenants,
  listDueDeletions,
  listReadyMedia,
  postponeByoDeletions,
  postponeDeletions,
  queueFileDeletion,
  queueStaleUploads,
  queueUnusedMedia,
  queueUploadDeletion,
  reserveFile,
  UPLOAD_GRACE_MS,
  type UploadTarget,
} from "./repo/files";
import { PLATFORM_SCOPE, type Scope, type TenantScope, tenantScope } from "./repo/scope";

export const TRIAL_QUOTA_BYTES = 50 * 1024 * 1024;
// The limit for one file in the creator's own bucket (SPEC §10).
export const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
export const UPLOAD_URL_TTL_SECONDS = 5 * 60;
export const DOWNLOAD_URL_TTL_SECONDS = 5 * 60;
// Uploaded images in public blocks (SPEC §6.3): signed when the page is rendered.
export const MEDIA_URL_TTL_SECONDS = 60 * 60;
export const MEDIA_MAX_BYTES = 10 * 1024 * 1024;
// By extension; the declared type must match. No SVG: it can carry script.
const MEDIA_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};
const MEDIA_MIMES = new Set(Object.values(MEDIA_TYPES));
export { UPLOAD_GRACE_MS };
// How long an unconfirmed upload in parts is left alone, because a slow connection needs hours for
// one. Fixed, so it is also the longest one can take.
export const MULTIPART_GRACE_MS = 24 * 60 * 60 * 1000;
// Workers Free allows an invocation 50 D1 queries (a db.batch counts as one) and 50 subrequests
// (#133); these keep at least 10 of each in hand. A batch of our due deletions takes 2 queries and
// no subrequest (the binding deletes; trial files are below the multipart threshold, so none has
// parts to abort), a batch of stale uploads 1 query. A batch in a creator's bucket takes up to 4
// queries (the list, the connection, the release, putting off what it refused) and a subrequest
// for each DELETE and each abort of an upload in parts. A request spends at most 9 queries and 30
// subrequests on them: a removal 2 of our batches and one of the bucket's; an upload start a
// batch of stale uploads and 2 of our batches, and 2 more after dropping a zip to make room. Its
// own work adds a few (session, resource, file, the removal or reservation, one abort).
export const REQUEST_BATCHES = 2;
export const REQUEST_BYO_SUBREQUESTS = 30;
// The hourly sweep (workers/app.ts), whose jobs share one invocation: 5 batches of each of our two
// queues (15 queries), then 4 creators' buckets at most, sharing 36 subrequests (17 queries), and
// a batch of unused images (1 query); with the session sweep (4) and, once a day, queueing moves
// (1 query, 1 subrequest) or rolling up the stats (1 query, 2 subrequests, stats-rollup.ts), at most
// 38 queries and 38 subrequests.
export const CRON_BATCHES = 5;
export const CRON_BYO_TENANTS = 4;
export const CRON_BYO_SUBREQUESTS = 36;
// With postponeByoDeletions' waits, about three weeks of a bucket not working.
export const BYO_DELETE_TRIES = 10;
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

// `quota`: refused because trial storage is full (the trial_quota_hit milestone, SPEC §8a).
export type Failure = { ok: false; status: number; error: string; quota?: true };
export const failure = (status: number, error: string): Failure => ({ ok: false, status, error });
const overQuota = (error: string): Failure => ({ ...failure(413, error), quota: true });

export const NOT_CONFIGURED = "File uploads are not set up yet. Try again later.";
export const BYO_UNAVAILABLE =
  "Your Cloudflare storage is not working, so files cannot be stored or read there. Open the Storage page to reconnect it.";
const BYO_REFUSED =
  "Your Cloudflare storage did not accept the file. Try again, and if it keeps failing reconnect it on the Storage page.";
// For the creator, when the store of `location` has no signer or cannot be opened.
export const unavailable = (location: FileLocation) =>
  failure(503, location === "trial" ? NOT_CONFIGURED : BYO_UNAVAILABLE);
const NO_ANSWER = "Storage is not answering. Try again in a minute.";
const OVER_QUOTA =
  "This file would take you past your 50 MB of trial storage. Space from removed files and failed uploads can take an hour to free up.";
const zipInTheWay = (freeAt: Date) => {
  const minutes = Math.max(1, Math.ceil((freeAt.getTime() - Date.now()) / 60_000));
  return `The “Download all” zip uses the space this file needs. It can make way in about ${minutes} ${minutes === 1 ? "minute" : "minutes"}: try again then.`;
};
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

const extensionOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
};
const isBlocked = (name: string) => BLOCKED_EXTENSIONS.has(extensionOf(name));

// Deletes the objects, then drops the parts of uploads that were never joined. Returns the ids of
// the rows whose object is gone and of those refused; throws when none could be deleted. Parts
// that stay are dropped by R2 itself after 7 days.
async function deleteObjects(store: FileStore, due: Awaited<ReturnType<typeof listDueDeletions>>) {
  const { deleted, refused, error } = await store.remove(due.map((row) => row.objectKey));
  const gone = due.filter((row) => deleted.includes(row.objectKey));
  const { signer } = store;
  if (signer) {
    await Promise.all(
      gone.map(async (row) => {
        if (row.uploadId) await abortMultipart(signer, row.objectKey, row.uploadId);
      }),
    );
  }
  const idsOf = (rows: typeof due) => rows.map((row) => row.id);
  return {
    gone: idsOf(gone),
    refused: idsOf(due.filter((row) => refused.includes(row.objectKey))),
    error,
  };
}

// Deletes the trial objects of removed files that are due, then their records, releasing the bytes
// (SPEC §6.2), in at most `batches` batches; the rest waits for the next run. The object goes
// first: when R2 fails, the records stay and are tried again an hour later. Returns the number
// of batches R2 refused, and whether the last one allowed was full, so more may be due.
export async function deleteDueTrialFiles(
  env: StoreEnv,
  scope: Scope,
  db: Db,
  batches = REQUEST_BATCHES,
  now = Date.now(),
) {
  let failed = 0;
  for (let i = 0; i < batches; i++) {
    const due = await listDueDeletions(scope, db, "trial", now);
    if (due.length === 0) return { failed, behind: false };
    const ids = due.map((row) => row.id);
    try {
      await deleteObjects(trialStore(env), due);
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

type Due = Awaited<ReturnType<typeof listDueDeletions>>;
// The subrequests deleting a row sends: a DELETE, and an abort for an upload in parts.
const costOf = (row: Due[number]) => (row.uploadId ? 2 : 1);

// Shares `subrequests` between the buckets whose due rows `lists` holds (each a batch at most): a
// row from each in turn, so a backlog in one bucket cannot keep the others waiting. Returns the
// rows each takes; the rest waits for the next run.
function shareSubrequests(lists: Due[], subrequests: number) {
  const taken: Due[] = lists.map(() => []);
  let left = subrequests;
  for (let more = true; more;) {
    more = false;
    lists.forEach((rows, i) => {
      const row = rows[taken[i].length];
      if (row && taken[i].length < DELETION_BATCH_SIZE && costOf(row) <= left) {
        left -= costOf(row);
        taken[i].push(row);
        more = true;
      }
    });
  }
  return taken;
}

// Deletes `due`, some of one workspace's deletions due in its own bucket. An object the bucket
// refuses waits, longer each time, and is given up in the end: it then stays with the creator.
// When the bucket cannot be used or does not answer, that goes for everything due in it.
async function deleteDueByoFiles(env: StoreEnv, scope: TenantScope, db: Db, due: Due, now: number) {
  if (due.length === 0) return;
  const store = await openStore(env, scope, db, "byo");
  const postpone = async (error: unknown, refused?: string[]) => {
    const givenUp = await postponeByoDeletions(scope, db, now, BYO_DELETE_TRIES, refused);
    const context = { tenantId: scope.tenantId, refused: refused?.length ?? "all", givenUp };
    logError("uploads: delete from a creator's bucket failed", error, context);
  };
  let result;
  try {
    if (!store) throw new StorageError("the connection is not usable");
    result = await deleteObjects(store, due);
  } catch (error) {
    // It answered, refusing every one: only those wait, not the rows it was not asked about.
    const refused = store && error instanceof StorageError ? due.map((row) => row.id) : undefined;
    await postpone(error, refused);
    return;
  }
  await finishDeletions(scope, db, result.gone);
  if (result.refused.length > 0) await postpone(result.error, result.refused);
}

// Both, after a removal in the workspace.
export async function processDueDeletions(env: StoreEnv, scope: TenantScope, db: Db) {
  await deleteDueTrialFiles(env, scope, db);
  const now = Date.now();
  const due = await listDueDeletions(scope, db, "byo", now);
  const [taken] = shareSubrequests([due], REQUEST_BYO_SUBREQUESTS);
  await deleteDueByoFiles(env, scope, db, taken, now);
}

// `media`: an image for an image block, not a file of the list.
export type UploadRequest = { name: string; size: number; mime: string; media?: boolean };
type SignedUpload =
  | { url: string; headers: Record<string, string> }
  | { uploadId: string; partSize: number };
// Without the upload ID: it stays on the file's row.
type StartedUpload = { ok: true; fileId: string } & (
  | { url: string; headers: Record<string, string> }
  | { partSize: number }
);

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

// Signs the upload, then records the file and reserves its size; null when `target` refuses it.
// In this order a failure to sign, or to create a multipart upload on R2, leaves nothing to give
// back, and a multipart upload that gets no reservation is aborted.
export async function signAndReserve(
  signer: Signer,
  scope: TenantScope,
  db: Db,
  row: Omit<Parameters<typeof reserveFile>[2], "uploadId">,
  target: UploadTarget,
  bundleOf?: string[],
): Promise<SignedUpload | null> {
  const upload = await signUpload(signer, row.objectKey, row.size, row.mime);
  const uploadId = "uploadId" in upload ? upload.uploadId : null;
  let reserved;
  try {
    reserved = await reserveFile(scope, db, { ...row, uploadId }, target, bundleOf);
  } finally {
    if (!reserved && uploadId) await abortMultipart(signer, row.objectKey, uploadId);
  }
  return reserved ? upload : null;
}

// Signs a PUT for exactly the declared size and type, then records the file as `uploading`, on
// trial storage reserving that size against the quota: R2 refuses a body of another length, so the
// reservation is the most the PUT can store. The browser must send `headers` with it. Signing comes
// first, so a failure there leaves nothing to give back. With `bundleOf`, the file is the resource's bundle of
// those files, refused like a full quota unless they are its ready files and it has no bundle.
export async function startUpload(
  env: StoreEnv,
  scope: TenantScope,
  db: Db,
  resourceId: string,
  storageMode: string,
  request: UploadRequest,
  bundleOf?: string[],
): Promise<StartedUpload | Failure> {
  const location: FileLocation = storageMode === "byo" ? "byo" : "trial";
  const name = cleanFileName(request.name);
  if (!name) return failure(400, `Use a file name of 1 to ${FILE_NAME_MAX} characters.`);
  if (isBlocked(name)) return failure(400, "Executable files cannot be uploaded.");
  if (!Number.isSafeInteger(request.size) || request.size <= 0) {
    return failure(400, "Choose a file that is not empty.");
  }
  if (location === "trial" && request.size > TRIAL_QUOTA_BYTES) {
    return overQuota("Trial storage holds 50 MB. Use a smaller file.");
  }
  if (request.size > MAX_FILE_BYTES) return failure(413, "A file can be at most 2 GB.");
  let mime = MIME_PATTERN.test(request.mime)
    ? request.mime.toLowerCase()
    : "application/octet-stream";
  if (request.media) {
    const type = Object.hasOwn(MEDIA_TYPES, extensionOf(name)) && MEDIA_TYPES[extensionOf(name)];
    if (!type || mime !== type) return failure(400, "Use a PNG, JPEG, WebP or GIF image.");
    if (request.size > MEDIA_MAX_BYTES) return failure(413, "An image can be at most 10 MB.");
    mime = type;
  }
  const fileId = uuidv7();
  const key = objectKey(location, scope, fileId, name);
  const kind = request.media ? ("media" as const) : ("file" as const);
  const values = { id: fileId, resourceId, objectKey: key, name, size: request.size, mime, kind };
  const started = (upload: SignedUpload): StartedUpload =>
    "uploadId" in upload
      ? { ok: true, fileId, partSize: upload.partSize }
      : { ok: true, fileId, ...upload };
  if (location === "byo") {
    const store = await openStore(env, scope, db, location);
    if (!store) return unavailable(location);
    const { cfAccountId, bucket } = store;
    try {
      const target = { location, cfAccountId, bucket };
      const upload = await signAndReserve(store.signer, scope, db, values, target, bundleOf);
      return upload ? started(upload) : failure(409, "Something changed meanwhile. Try again.");
    } catch (error) {
      if (!(error instanceof StorageError)) throw error;
      logError("uploads: a creator's bucket refused an upload", error);
      return failure(502, BYO_REFUSED);
    }
  }
  const { signer } = trialStore(env);
  if (!signer) return unavailable(location);
  // Space from uploads abandoned or files removed earlier may be free by now. The workspace's own
  // are queued here, so another's backlog in the hourly sweep cannot keep them reserved.
  await queueStaleUploads(scope, db, Date.now(), UPLOAD_GRACE_MS, MULTIPART_GRACE_MS);
  const { behind } = await deleteDueTrialFiles(env, scope, db);
  const target = { location, quota: TRIAL_QUOTA_BYTES };
  const reserve = () => signAndReserve(signer, scope, db, values, target, bundleOf);
  let upload = await reserve();
  // A creator's files come before "Download all" zips (SPEC §6.2). Not while earlier deletions
  // are still waiting: the zips' space would not be free in this request.
  if (!upload && !bundleOf && !behind) {
    const room = await dropBundlesFor(scope, db, request.size, TRIAL_QUOTA_BYTES, UPLOAD_GRACE_MS);
    if (room instanceof Date) return overQuota(zipInTheWay(room));
    if (room) {
      await deleteDueTrialFiles(env, scope, db);
      upload = await reserve();
    }
  }
  return upload ? started(upload) : overQuota(OVER_QUOTA);
}

type FileRow = NonNullable<Awaited<ReturnType<typeof getFile>>>;
const publicFile = (row: FileRow) => ({ id: row.id, name: row.name, size: row.size });

// Signs the PUT of one part of a multipart upload, asked for just before the part is sent so a
// slow upload does not outlive its URLs. The key and the upload ID come from the file's row.
export async function signFilePart(
  env: StoreEnv,
  scope: TenantScope,
  db: Db,
  resourceId: string,
  fileId: string,
  partNumber: number,
): Promise<{ ok: true; url: string } | Failure> {
  const file = await getFile(scope, db, fileId);
  if (!file || file.resourceId !== resourceId || file.status !== "uploading") {
    return failure(404, "This upload no longer exists.");
  }
  if (!file.uploadId) return failure(400, "This file is not uploaded in parts.");
  const store = await openStore(env, scope, db, file.location);
  if (!store?.signer) return unavailable(file.location);
  const url = await signPart(store.signer, file.objectKey, file.uploadId, file.size, partNumber);
  return url ? { ok: true, url } : failure(400, "This file has no such part.");
}

// After the browser's PUT, or its parts, which are joined first: a HEAD gives the real size, which
// replaces the declared one. A trial object past the quota is removed like any other file
// (SPEC §6.2). `etags` are the parts' (parseEtags).
export async function completeUpload(
  env: StoreEnv,
  scope: TenantScope,
  db: Db,
  resourceId: string,
  fileId: string,
  etags: string,
): Promise<{ ok: true; file: ReturnType<typeof publicFile> } | Failure> {
  const file = await getFile(scope, db, fileId);
  if (!file || file.resourceId !== resourceId) return failure(404, "This upload no longer exists.");
  if (file.status === "ready") return { ok: true, file: publicFile(file) };
  const store = await openStore(env, scope, db, file.location);
  if (!store) return unavailable(file.location);
  let joined;
  if (file.uploadId) {
    const parts = parseEtags(etags, file.size);
    if (!parts) {
      return failure(400, "The list of uploaded parts is not valid. Try uploading the file again.");
    }
    if (!store.signer) return unavailable(file.location);
    joined = await completeMultipart(store.signer, file.objectKey, file.uploadId, parts);
    if (joined === "retry") return failure(502, NO_ANSWER);
  }
  // Also after a failed join: the object is there when another request joined the parts.
  let head;
  try {
    head = await store.head(file.objectKey);
  } catch (error) {
    logError("uploads: confirming an upload failed", error);
    return failure(502, NO_ANSWER);
  }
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
  const ready = await confirmFile(scope, db, file, head.size, TRIAL_QUOTA_BYTES, UPLOAD_GRACE_MS);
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
  if (joined && !current) {
    await store.remove([file.objectKey]).catch((error: unknown) => {
      logError("uploads: deleting a removed file's late object failed", error);
    });
  }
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

// A presigned GET of `key`, R2 answering with this type and disposition.
async function signGet(
  signer: Signer,
  key: string,
  ttl: number,
  type: string,
  disposition: string,
) {
  const url = signer.objectUrl(key);
  url.searchParams.set("X-Amz-Expires", String(ttl));
  url.searchParams.set("response-content-disposition", disposition);
  url.searchParams.set("response-content-type", type);
  const signed = await signer.client.sign(url, { method: "GET", aws: { signQuery: true } });
  // URLSearchParams writes a space as "+", which S3 APIs may read literally; a real plus is %2B.
  return signed.url.replaceAll("+", "%20");
}

// A presigned GET of a file. The stored type is the uploader's choice, so R2 is told to answer
// with a neutral one and as an attachment: nothing a creator uploads opens as a page. The caller
// decides whether the visitor may have the file.
export const signDownload = (signer: Signer, file: { objectKey: string; name: string }) =>
  signGet(
    signer,
    file.objectKey,
    DOWNLOAD_URL_TTL_SECONDS,
    "application/octet-stream",
    attachmentDisposition(file.name),
  );

// Presigned GETs (1 h) of the resource's ready uploaded images among `ids`, by id, shown inline
// as the image type checked at upload (never another). The caller passes only images the
// viewer's page shows (mediaIdsOf). One that cannot be signed now is left out.
export async function signMedia(
  env: StoreEnv,
  scope: TenantScope,
  db: Db,
  resourceId: string,
  ids: string[],
): Promise<Record<string, string>> {
  if (ids.length === 0) return {};
  const wanted = (await listReadyMedia(scope, db, resourceId)).filter(
    (file) => ids.includes(file.id) && MEDIA_MIMES.has(file.mime),
  );
  const urls: Record<string, string> = {};
  for (const location of ["trial", "byo"] as const) {
    const here = wanted.filter((file) => file.location === location);
    const signer = here.length > 0 && (await openStore(env, scope, db, location))?.signer;
    if (!signer) continue;
    for (const file of here) {
      urls[file.id] = await signGet(
        signer,
        file.objectKey,
        MEDIA_URL_TTL_SECONDS,
        file.mime,
        "inline",
      );
    }
  }
  return urls;
}

// The same from wherever the file is, or null when it cannot be had from there now. A creator can
// revoke our key or delete the object at any time, so their bucket is asked first (a HEAD):
// otherwise the visitor would be sent to an R2 error.
export async function downloadUrl(
  env: StoreEnv,
  scope: TenantScope,
  db: Db,
  file: { location: FileLocation; objectKey: string; name: string },
): Promise<string | null> {
  const store = await openStore(env, scope, db, file.location);
  if (!store?.signer) return null;
  if (file.location === "byo") {
    try {
      if (!(await store.head(file.objectKey))) throw new StorageError("storage: object is missing");
    } catch (error) {
      logError("downloads: a creator's bucket cannot serve a file", error);
      return null;
    }
  }
  return signDownload(store.signer, file);
}

// Cancels an upload or removes an uploaded file. It leaves the list at once; its object and its
// quota share go once the upload URL can no longer write it, which may be now. An unfinished
// multipart upload is aborted.
export async function removeFile(
  env: StoreEnv,
  scope: TenantScope,
  db: Db,
  resourceId: string,
  fileId: string,
): Promise<{ ok: true } | Failure> {
  const file = await getFile(scope, db, fileId);
  if (!file || file.resourceId !== resourceId) return failure(404, "This file no longer exists.");
  if (file.uploadId && file.status === "uploading") {
    const store = await openStore(env, scope, db, file.location);
    if (store?.signer) await abortMultipart(store.signer, file.objectKey, file.uploadId);
  }
  await queueFileDeletion(scope, db, fileId, UPLOAD_GRACE_MS);
  await processDueDeletions(env, scope, db);
  return { ok: true };
}

// Some of each batch due in the creators' buckets, for up to CRON_BYO_TENANTS workspaces, longest
// due first, sharing the run's subrequests. One whose bucket or connection is broken only puts off
// its own. Logged when deletions are left that are due now.
async function sweepByoDeletions(env: StoreEnv, db: Db, now: number) {
  // One more than is taken, of each, says whether any are left.
  const listed = await listByoDeletionTenants(PLATFORM_SCOPE, db, now, CRON_BYO_TENANTS + 1);
  const tenantIds = listed.slice(0, CRON_BYO_TENANTS);
  const lists: Due[] = [];
  for (const tenantId of tenantIds) {
    const scope = tenantScope(tenantId);
    lists.push(await listDueDeletions(scope, db, "byo", now, DELETION_BATCH_SIZE + 1));
  }
  const taken = shareSubrequests(lists, CRON_BYO_SUBREQUESTS);
  for (const [i, tenantId] of tenantIds.entries()) {
    await deleteDueByoFiles(env, tenantScope(tenantId), db, taken[i], now).catch(
      (error: unknown) => {
        logError("uploads: sweep of a creator's bucket failed", error, { tenantId });
      },
    );
  }
  if (listed.length > tenantIds.length || lists.some((rows, i) => rows.length > taken[i].length)) {
    const limit = CRON_BYO_TENANTS;
    logError("uploads: sweep is behind", undefined, { queue: "creators' buckets", limit });
  }
}

// The hourly sweep (workers/app.ts, SPEC §6.2): carries out due deletions, then queues uploads
// never confirmed or removed (a closed tab), whose objects go on the next run or, on trial storage, the
// workspace's next upload. At most `batches` batches of each, deletions first, so a backlog of one
// cannot hold up the other; a queue that used up its batches is logged. Throws when our own bucket
// refused any, so the cron run shows as failed; a creator's bucket that fails is only logged.
export async function sweepUploads(
  env: StoreEnv,
  db: Db,
  now = Date.now(),
  batches = CRON_BATCHES,
) {
  const { failed, behind } = await deleteDueTrialFiles(env, PLATFORM_SCOPE, db, batches, now);
  if (behind) logError("uploads: sweep is behind", undefined, { queue: "due deletions", batches });
  await sweepByoDeletions(env, db, now);
  let queued = DELETION_BATCH_SIZE;
  for (let i = 0; i < batches && queued >= DELETION_BATCH_SIZE; i++) {
    queued = await queueStaleUploads(PLATFORM_SCOPE, db, now, UPLOAD_GRACE_MS, MULTIPART_GRACE_MS);
  }
  if (queued >= DELETION_BATCH_SIZE) {
    logError("uploads: sweep is behind", undefined, { queue: "stale uploads", batches });
  }
  // Their objects go with the next run's deletions.
  if ((await queueUnusedMedia(PLATFORM_SCOPE, db, now)) >= DELETION_BATCH_SIZE) {
    logError("uploads: sweep is behind", undefined, { queue: "unused images", batches: 1 });
  }
  if (failed > 0) throw new Error(`uploads: ${failed} deletion batches failed`);
}
