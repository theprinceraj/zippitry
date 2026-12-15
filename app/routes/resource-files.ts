import { env } from "cloudflare:workers";

import { siteContext } from "~/lib/site";
import { readOnlyMessage } from "~/lib/workspace";
import { getDb } from "~/server/db/client";
import { isRateLimited } from "~/server/rate-limit";
import { getResource } from "~/server/repo/resources";
import { requireWorkspace } from "~/server/session";
import {
  completeTrialUpload,
  removeTrialFile,
  signTrialPart,
  startTrialUpload,
} from "~/server/uploads";

import type { Route } from "./+types/resource-files";

const notFound = () => new Response("Not Found", { status: 404 });

// GET has nothing to show.
export function loader() {
  throw notFound();
}

// POST /resources/:id/files, from the file-list block (SPEC §6.3), answering JSON:
// - intent=start, name, size, mime → { fileId, url, headers }: PUT the bytes to `url` with
//   `headers` (presigned for exactly `size` bytes, 5 min). Over 100 MB → { fileId, uploadId,
//   partSize } instead: send the file in parts of `partSize` bytes
// - intent=part, fileId, uploadId, partNumber (from 1) → { url }: PUT that part to `url` (5 min)
// - intent=complete, fileId → { file }: the upload is confirmed by a HEAD and counted. After parts,
//   also uploadId and etags (a JSON array of every part's ETag, in order)
// - intent=remove, fileId → {}: cancels an upload (with its uploadId, if any) or deletes an
//   uploaded file
// Errors are { error } with a 4xx/5xx status.
export async function action({ context, request, params }: Route.ActionArgs) {
  if (context.get(siteContext).kind !== "dashboard") throw notFound();
  const { tenant, scope } = requireWorkspace(context, request);
  const db = getDb(env.DB);
  const resource = await getResource(scope, db, params.id);
  if (!resource) throw notFound();
  const readOnly = readOnlyMessage(tenant.status, "its files");
  if (readOnly) return Response.json({ error: readOnly }, { status: 403 });

  const form = await request.formData();
  const field = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value : "";
  };
  const intent = field("intent");
  const uploadId = field("uploadId");
  let result;
  if (intent === "start") {
    if (await isRateLimited(env.UPLOAD_LIMITER, `upload:${tenant.id}`)) {
      const error = "That is a lot of uploads at once. Wait a minute, then try again.";
      return Response.json({ error }, { status: 429 });
    }
    const size = field("size");
    result = await startTrialUpload(env, scope, db, resource.id, tenant.storageMode, {
      name: field("name"),
      size: /^\d{1,16}$/.test(size) ? Number(size) : Number.NaN,
      mime: field("mime"),
    });
  } else if (intent === "part") {
    // Not rate limited: a fast connection can need hundreds of parts a minute, and only an upload
    // that a limited `start` recorded has any.
    const part = field("partNumber");
    const partNumber = /^\d{1,5}$/.test(part) ? Number(part) : Number.NaN;
    const fileId = field("fileId");
    result = await signTrialPart(env, scope, db, resource.id, fileId, uploadId, partNumber);
  } else if (intent === "complete") {
    const parts = uploadId ? { uploadId, etags: field("etags") } : undefined;
    result = await completeTrialUpload(env, scope, db, resource.id, field("fileId"), parts);
  } else if (intent === "remove") {
    result = await removeTrialFile(env, scope, db, resource.id, field("fileId"), uploadId);
  } else {
    return Response.json({ error: "Unknown action." }, { status: 400 });
  }
  if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
  const { ok: _ok, ...body } = result;
  return Response.json(body);
}
