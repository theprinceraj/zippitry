import { env } from "cloudflare:workers";

import { siteContext } from "~/lib/site";
import { readOnlyMessage } from "~/lib/workspace";
import { bundleSources, startBundle } from "~/server/bundles";
import { getDb } from "~/server/db/client";
import { captureMilestone } from "~/server/posthog";
import { isRateLimited } from "~/server/rate-limit";
import { getResource } from "~/server/repo/resources";
import { requireWorkspace } from "~/server/session";
import { completeUpload, removeFile, signFilePart, signMedia, startUpload } from "~/server/uploads";

import type { Route } from "./+types/resource-files";

const notFound = () => new Response("Not Found", { status: 404 });

// GET has nothing to show.
export function loader() {
  throw notFound();
}

// POST /resources/:id/files, from the file-list block (SPEC §6.3), answering JSON:
// - intent=start, name, size, mime → { fileId, url, headers }: PUT the bytes to `url` with
//   `headers` (presigned for exactly `size` bytes, 5 min). Over 100 MB → { fileId, partSize }
//   instead: send the file in parts of `partSize` bytes. With media=1, an image for an image
//   block: PNG, JPEG, WebP or GIF, at most 10 MB
// - intent=media-url, fileId → { url }: a presigned GET (1 h) of that uploaded image, for the editor
// - intent=part, fileId, partNumber (from 1) → { url }: PUT that part to `url` (5 min)
// - intent=complete, fileId → { file }: the upload is confirmed by a HEAD and counted. After parts,
//   also etags (a JSON array of every part's ETag, in order)
// - intent=remove, fileId → {}: cancels an upload or deletes an uploaded file
// - intent=bundle-sources → { files: [{ id, name, url }] }: what to zip for "Download all", each
//   with a presigned GET (5 min)
// - intent=bundle-start, files (ids, comma-separated), size → as start, for the zip of them
// Errors are { error } with a 4xx/5xx status.
export async function action({ context, request, params }: Route.ActionArgs) {
  if (context.get(siteContext).kind !== "dashboard") throw notFound();
  const { user, tenant, scope } = requireWorkspace(context, request);
  const db = getDb(env.DB);
  const resource = await getResource(scope, db, params.id);
  if (!resource) throw notFound();
  const form = await request.formData();
  const field = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value : "";
  };
  const intent = field("intent");
  // Only a read: a read-only editor still shows its images.
  if (intent === "media-url") {
    const fileId = field("fileId");
    const url = (await signMedia(env, scope, db, resource.id, [fileId]))[fileId];
    if (!url) return Response.json({ error: "This image no longer exists." }, { status: 404 });
    return Response.json({ url });
  }
  const readOnly = readOnlyMessage(tenant.status, "its files");
  if (readOnly) return Response.json({ error: readOnly }, { status: 403 });
  if (["start", "bundle-sources", "bundle-start"].includes(intent)) {
    if (await isRateLimited(env.UPLOAD_LIMITER, `upload:${tenant.id}`)) {
      const error = "That is a lot of uploads at once. Wait a minute, then try again.";
      return Response.json({ error }, { status: 429 });
    }
  }
  const size = /^\d{1,16}$/.test(field("size")) ? Number(field("size")) : Number.NaN;
  let result;
  if (intent === "start") {
    result = await startUpload(env, scope, db, resource.id, tenant.storageMode, {
      name: field("name"),
      size,
      mime: field("mime"),
      media: field("media") === "1",
    });
  } else if (intent === "part") {
    // Not rate limited: a fast connection can need hundreds of parts a minute, and only an upload
    // that a limited `start` recorded has any.
    const part = field("partNumber");
    const partNumber = /^\d{1,5}$/.test(part) ? Number(part) : Number.NaN;
    result = await signFilePart(env, scope, db, resource.id, field("fileId"), partNumber);
  } else if (intent === "complete") {
    const fileId = field("fileId");
    result = await completeUpload(env, scope, db, resource.id, fileId, field("etags"));
  } else if (intent === "remove") {
    result = await removeFile(env, scope, db, resource.id, field("fileId"));
  } else if (intent === "bundle-sources") {
    result = await bundleSources(env, scope, db, tenant, resource);
  } else if (intent === "bundle-start") {
    const fileIds = field("files").split(",");
    result = await startBundle(env, scope, db, tenant, resource, fileIds, size);
  } else {
    return Response.json({ error: "Unknown action." }, { status: 400 });
  }
  if (!result.ok) {
    if (result.quota) captureMilestone(user.id, "trial_quota_hit");
    return Response.json({ error: result.error }, { status: result.status });
  }
  const { ok: _ok, ...body } = result;
  return Response.json(body);
}
