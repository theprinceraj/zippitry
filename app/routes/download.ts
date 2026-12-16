import { env } from "cloudflare:workers";
import type { HeadersFunction } from "react-router";

import { siteContext } from "~/lib/site";
import { creatorTenant } from "~/server/creator";
import { getDownload } from "~/server/downloads";
import { trackEvent } from "~/server/events";
import { readUnlocks } from "~/server/unlock";
import { downloadUrl } from "~/server/uploads";

import type { Route } from "./+types/download";

const NO_STORE = { "Cache-Control": "private, no-store" };

// One answer for every file this visitor may not have, so it never says whether the file exists.
const refuse = () =>
  new Response("This file is not available. Open its page and unlock it there first.", {
    status: 404,
    headers: NO_STORE,
  });

// `<handle>.<root>/d/:fileId` (SPEC §6.3): 302 to a presigned GET (5 min) when the resource's page
// shows this visitor the file. The bytes go from R2 to the browser, never through here.
export async function loader({ context, request, params }: Route.LoaderArgs) {
  const site = context.get(siteContext);
  if (site.kind !== "creator") throw refuse();
  const { tenant, scope, db } = await creatorTenant(site.handle).catch((error: unknown) => {
    // Its 404 and 451 carry no Cache-Control.
    if (error instanceof Response) error.headers.set("Cache-Control", NO_STORE["Cache-Control"]);
    throw error;
  });
  const unlocks = await readUnlocks(request, env, tenant.id);
  const file = await getDownload(scope, db, params.fileId, unlocks);
  if (!file) throw refuse();
  const url = await downloadUrl(env, scope, db, file);
  if (!url) {
    throw new Response("Downloads are unavailable right now. Try again later.", {
      status: 503,
      headers: NO_STORE,
    });
  }
  trackEvent(request, tenant.id, { event: "download", resourceId: file.resourceId });
  return new Response(null, { status: 302, headers: { ...NO_STORE, Location: url } });
}

// Downloads are GET only.
export function action() {
  throw refuse();
}

// For React Router's own `/d/:fileId.data` form, which does not keep a response's headers.
export const headers: HeadersFunction = () => NO_STORE;
