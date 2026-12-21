// "Download all" (SPEC §6.3): the creator's browser zips a published resource's files and uploads
// the zip as its bundle. The server says when one is wanted, signs the URLs, and accepts only a
// zip of the files the resource has now; repo/files.ts drops it when they change.
import { BUNDLE_MAX_BYTES, type BundleInfo } from "../components/editor/files-context";
import { showsFileList } from "../components/blocks/block-renderer";
import { pageBlocks } from "../lib/blocks";
import type { Db } from "./db/client";
import type { FileLocation } from "./db/schema";
import { openStore } from "./file-store";
import type { Signer } from "./multipart";
import { getBundle, queueAbandonedBundle } from "./repo/bundles";
import { listReadyFiles } from "./repo/files";
import type { getResource } from "./repo/resources";
import type { TenantScope } from "./repo/scope";
import { getTenant } from "./repo/tenants";
import {
  deleteDueTrialFiles,
  failure,
  type Failure,
  signDownload,
  startUpload,
  TRIAL_QUOTA_BYTES,
  unavailable,
  UPLOAD_GRACE_MS,
} from "./uploads";

type Resource = NonNullable<Awaited<ReturnType<typeof getResource>>>;
type Workspace = { status: string; storageMode: string };
type ReadyFiles = Awaited<ReturnType<typeof listReadyFiles>>;

// An upload unconfirmed for this long (a closed tab) no longer stops another one. A zip that goes
// up in parts (over 100 MB) takes longer.
export const BUNDLE_ABANDONED_MS = 15 * 60 * 1000;
export const LARGE_BUNDLE_ABANDONED_MS = 60 * 60 * 1000;
// The most a zip adds per file: its headers (76 bytes) and its name, twice, in UTF-8.
const ENTRY_OVERHEAD = 2048;
const NO_ROOM =
  "The zip does not fit in what is left of your 50 MB of trial storage. Visitors can still download the files one by one. Space from removed files can take an hour to free up.";
const CHANGED = "Its files changed, or another tab is preparing the zip. Try again.";

const totalSize = (files: ReadyFiles) => files.reduce((sum, file) => sum + file.size, 0);

// Whether the resource has a bundle, or should get one: active workspace, published, at least two
// files, not too large together, and a file list on its page.
export async function bundleInfo(
  scope: TenantScope,
  db: Db,
  tenant: Workspace,
  resource: Resource,
  files: ReadyFiles,
): Promise<BundleInfo> {
  if (
    tenant.status !== "active" ||
    resource.status !== "published" ||
    files.length < 2 ||
    !showsFileList(pageBlocks(resource.blocks, true), true)
  ) {
    return { status: "none", size: 0 };
  }
  if (totalSize(files) > BUNDLE_MAX_BYTES) return { status: "too_large", size: 0 };
  const bundle = await getBundle(scope, db, resource.id);
  if (bundle?.status === "ready") return { status: "ready", size: bundle.size };
  const patience = bundle?.uploadId ? LARGE_BUNDLE_ABANDONED_MS : BUNDLE_ABANDONED_MS;
  const building = bundle && bundle.createdAt.getTime() > Date.now() - patience;
  return { status: building ? "building" : "wanted", size: 0 };
}

const dropAbandoned = (scope: TenantScope, db: Db, resourceId: string) =>
  queueAbandonedBundle(
    scope,
    db,
    resourceId,
    new Date(Date.now() - BUNDLE_ABANDONED_MS),
    new Date(Date.now() - LARGE_BUNDLE_ABANDONED_MS),
    UPLOAD_GRACE_MS,
  );

// The files to zip, each with a presigned GET. Refused before the browser downloads anything when
// the zip cannot fit in trial storage: it is stored uncompressed, so it is larger than its files
// together.
export async function bundleSources(
  env: Env,
  scope: TenantScope,
  db: Db,
  tenant: Workspace,
  resource: Resource,
): Promise<{ ok: true; files: { id: string; name: string; url: string }[] } | Failure> {
  const files = await listReadyFiles(scope, db, resource.id);
  if ((await bundleInfo(scope, db, tenant, resource, files)).status !== "wanted") {
    return failure(409, CHANGED);
  }
  await dropAbandoned(scope, db, resource.id);
  if (tenant.storageMode === "trial") {
    await deleteDueTrialFiles(env, scope, db);
    const used = (await getTenant(scope, { db, kv: env.KV }))?.trialBytesUsed ?? 0;
    if (used + totalSize(files) > TRIAL_QUOTA_BYTES) return failure(413, NO_ROOM);
  }
  // A workspace that connected its bucket may have files in both places.
  const signers = new Map<FileLocation, Signer>();
  const sources = [];
  for (const file of files) {
    const { id, name, location } = file;
    const signer = signers.get(location) ?? (await openStore(env, scope, db, location))?.signer;
    if (!signer) return unavailable(location);
    signers.set(location, signer);
    sources.push({ id, name, url: await signDownload(signer, file) });
  }
  return { ok: true, files: sources };
}

// Starts the upload of a zip of `fileIds`, named after the resource. Confirmed and cancelled like
// any upload.
export async function startBundle(
  env: Env,
  scope: TenantScope,
  db: Db,
  tenant: Workspace,
  resource: Resource,
  fileIds: string[],
  size: number,
) {
  let total = 0;
  const wanted = async () => {
    const files = await listReadyFiles(scope, db, resource.id);
    total = totalSize(files);
    const ids = new Set(fileIds);
    return (
      files.length === ids.size &&
      files.every((file) => ids.has(file.id)) &&
      (await bundleInfo(scope, db, tenant, resource, files)).status === "wanted"
    );
  };
  if (!(await wanted())) return failure(409, CHANGED);
  if (!(size >= total && size <= total + fileIds.length * ENTRY_OVERHEAD)) {
    return failure(400, "The zip has an unexpected size. Try again.");
  }
  await dropAbandoned(scope, db, resource.id);
  const request = { name: `${resource.slug}.zip`, size, mime: "application/zip" };
  const started = await startUpload(
    env,
    scope,
    db,
    resource.id,
    tenant.storageMode,
    request,
    fileIds,
  );
  if (started.ok) return started;
  // The insert decides; it refuses a changed set or a racing bundle like a full quota, or a changed
  // connection.
  if (started.status === 409) return failure(409, CHANGED);
  if (started.status !== 413) return started;
  return (await wanted()) ? failure(413, NO_ROOM) : failure(409, CHANGED);
}
