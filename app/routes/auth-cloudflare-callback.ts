import { env, waitUntil } from "cloudflare:workers";
import { redirect } from "react-router";

import { siteContext } from "~/lib/site";
import { cloudflareConfig, completeCloudflareConnect, ConnectError } from "~/server/cloudflare";
import { getDb } from "~/server/db/client";
import { logError } from "~/server/log";
import { queueMigration } from "~/server/migrate";
import { captureMilestone } from "~/server/posthog";
import { clearOAuthCookie } from "~/server/oauth-state";
import { tenantScope } from "~/server/repo/scope";
import { tenantContext, userContext } from "~/server/session";
import { canEncrypt } from "~/server/storage-crypto";

import type { Route } from "./+types/auth-cloudflare-callback";

const back = (path: string) =>
  redirect(path, { headers: { "Set-Cookie": clearOAuthCookie(), "Cache-Control": "no-store" } });

// GET /auth/cloudflare/callback: Cloudflare sends the browser back here. Every outcome returns to
// /storage, with an error code or a notice, and clears the `__Host-oauth` cookie.
export async function loader({ request, context }: Route.LoaderArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  // Not requireWorkspace: it would carry this URL, and the code in it, to /login.
  if (!user || !tenant) return back("/login?redirectTo=%2Fstorage");
  const config = cloudflareConfig(env);
  // /storage itself says why connecting is off.
  if (!config || tenant.status !== "active" || !canEncrypt(env)) return back("/storage");
  try {
    const connecting = completeCloudflareConnect(env.KV, config, request, user.id, {
      env,
      db: getDb(env.DB),
      scope: tenantScope(tenant.id),
      handle: tenant.handle,
      origin: new URL(request.url).origin,
    });
    // A closed tab must not stop it before the grant is revoked.
    waitUntil(connecting.catch(() => {}));
    const pick = await connecting;
    // Trial files move to the new bucket in the background (SPEC §6.4).
    // A pick starts the flow again for the chosen account: neither success nor failure yet.
    if (!pick) {
      // Connected already: recorded even if queueing the move fails.
      captureMilestone(user.id, "cloudflare_connect_succeeded", { method: "oauth" });
      await queueMigration(env, tenant.id);
    }
    return back(pick ? `/storage?pick=${pick}` : "/storage?connected=1");
  } catch (error) {
    if (!(error instanceof ConnectError)) throw error;
    captureMilestone(user.id, "cloudflare_connect_failed", { method: "oauth", reason: error.code });
    if (error.cause !== undefined) {
      logError("cloudflare connect failed", error.cause, { reason: error.code });
    }
    return back(`/storage?error=${error.code}${error.leftover ? "&leftover=1" : ""}`);
  }
}
