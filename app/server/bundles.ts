// "Download all" (SPEC §6.3): the creator's browser zips a published resource's files and uploads
// the zip as its bundle. The server says when one is wanted, signs the URLs, and accepts only a
// zip of the files the resource has now; repo/files.ts drops it when they change.
import type { BundleInfo } from "../components/editor/files-context";
import { showsFileList } from "../components/blocks/block-renderer";
import { pageBlocks } from "../lib/blocks";
import type { Db } from "./db/client";
import { getBundle, queueAbandonedBundle } from "./repo/bundles";
import { listReadyFiles } from "./repo/files";
import type { getResource } from "./repo/resources";
import type { TenantScope } from "./repo/scope";
import { getTenant } from "./repo/tenants";
import {
  failure,
  type Failure,
  NOT_CONFIGURED,
  processDueDeletions,
  startTrialUpload,
  TRIAL_QUOTA_BYTES,
  trialDownloadUrl,
  UPLOAD_GRACE_MS,
} from "./uploads";

type Resource = NonNullable<Awaited<ReturnType<typeof getResource>>>;
type Workspace = { status: string; storageMode: string };
type ReadyFiles = Awaited<ReturnType<typeof listReadyFiles>>;

// An upload unconfirmed for this long (a closed tab) no longer stops another one.
export const BUNDLE_ABANDONED_MS = 15 * 60 * 1000;
// The most a zip adds per file: its headers (76 bytes) and its name, twice, in UTF-8.
const ENTRY_OVERHEAD = 2048;
const NO_ROOM =
  "The zip does not fit in what is left of your 50 MB of trial storage. Visitors can still download the files one by one. Space from removed files can take an hour to free up.";
const CHANGED = "Its files changed, or another tab is preparing the zip. Try again.";

// Whether the resource has a bundle, or should get one: active workspace on trial storage,
// published, at least two files, and a file list on its page.
export async function bundleInfo(
  scope: TenantScope,
  db: Db,
  tenant: Workspace,
  resource: Resource,
  files: ReadyFiles,
): Promise<BundleInfo> {
  if (
    tenant.status !== "active" ||
    tenant.storageMode !== "trial" ||
    resource.status !== "published" ||
    files.length < 2 ||
    !showsFileList(pageBlocks(resource.blocks, true), true)
  ) {
    return { status: "none", size: 0 };
  }
  const bundle = await getBundle(scope, db, resource.id);
  if (bundle?.status === "ready") return { status: "ready", size: bundle.size };
  const building = bundle && bundle.createdAt.getTime() > Date.now() - BUNDLE_ABANDONED_MS;
  return { status: building ? "building" : "wanted", size: 0 };
}

const dropAbandoned = (scope: TenantScope, db: Db, resourceId: string) =>
  queueAbandonedBundle(
    scope,
    db,
    resourceId,
    new Date(Date.now() - BUNDLE_ABANDONED_MS),
    UPLOAD_GRACE_MS,
  );

// The files to zip, each with a presigned GET. Refused before the browser downloads anything when
// the zip cannot fit: it is stored uncompressed, so it is larger than its files together.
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
  await processDueDeletions(env, scope, db);
  const used = (await getTenant(scope, { db, kv: env.KV }))?.trialBytesUsed ?? 0;
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (used + total > TRIAL_QUOTA_BYTES) return failure(413, NO_ROOM);
  const sources = [];
  for (const { id, name, objectKey } of files) {
    const url = await trialDownloadUrl(env, { objectKey, name });
    if (!url) return failure(503, NOT_CONFIGURED);
    sources.push({ id, name, url });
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
    total = files.reduce((sum, file) => sum + file.size, 0);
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
  const started = await startTrialUpload(
    env,
    scope,
    db,
    resource.id,
    tenant.storageMode,
    request,
    fileIds,
  );
  if (started.ok || started.status !== 413) return started;
  // The insert decides; it refuses a changed set or a racing bundle like a full quota.
  return (await wanted()) ? failure(413, NO_ROOM) : failure(409, CHANGED);
}
