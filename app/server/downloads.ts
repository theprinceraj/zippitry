// Who may see and download a resource's files (SPEC §6.3): exactly the visitors whose page shows
// them, decided from the stored blocks and the unlock cookie, never from the request's claims.
import { showsFileList } from "../components/blocks/block-renderer";
import { pageBlocks } from "../lib/blocks";
import type { Db } from "./db/client";
import { getBundle } from "./repo/bundles";
import { getFile, listReadyFiles } from "./repo/files";
import { getResource } from "./repo/resources";
import type { TenantScope } from "./repo/scope";

// The files for a page made of `blocks` (from pageBlocks), and the "Download all" zip when there
// is one. None when it shows no file list, so a gated list's names, sizes, ids and count stay out
// of the loader data.
export async function shownFiles(
  scope: TenantScope,
  db: Db,
  resourceId: string,
  blocks: unknown,
  unlocked: boolean,
) {
  if (!showsFileList(blocks, unlocked)) return { files: [], bundle: null };
  const [files, bundle] = await Promise.all([
    listReadyFiles(scope, db, resourceId),
    getBundle(scope, db, resourceId),
  ]);
  return { files, bundle: bundle?.status === "ready" ? bundle : null };
}

// The scope's file or bundle, if a visitor who unlocked the resources in `unlocks` may download it: ready,
// on a published resource whose page lists its files for them. Undefined for every other case.
export async function getDownload(
  scope: TenantScope,
  db: Db,
  fileId: string,
  unlocks: ReadonlySet<string>,
) {
  const file = await getFile(scope, db, fileId);
  // Files in a creator's own bucket arrive with M14. Media is not listed, so it has no download.
  if (!file || file.status !== "ready" || file.location !== "trial" || file.kind === "media") {
    return undefined;
  }
  const resource = await getResource(scope, db, file.resourceId);
  if (!resource || resource.status !== "published") return undefined;
  const unlocked = unlocks.has(resource.id);
  return showsFileList(pageBlocks(resource.blocks, unlocked), unlocked) ? file : undefined;
}
