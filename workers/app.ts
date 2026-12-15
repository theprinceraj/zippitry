import { createRequestHandler, RouterContextProvider } from "react-router";

import { routeHost, siteContext } from "~/lib/site";
import { getDb } from "~/server/db/client";
import { serveImage } from "~/server/images";
import { deleteStaleSessions } from "~/server/repo/sessions";
import {
  isCrossOriginMutation,
  loadSession,
  SESSION_COOKIE,
  tenantContext,
  userContext,
} from "~/server/session";
import { sweepStaleTrialUploads } from "~/server/uploads";

const requestHandler = createRequestHandler(
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE,
);

export default {
  async fetch(request, env) {
    // CSRF (SPEC §10), for every host and route.
    if (isCrossOriginMutation(request)) {
      return new Response("Forbidden", { status: 403 });
    }

    const url = new URL(request.url);
    const route = routeHost(url.hostname, env.ROOT_DOMAIN);

    if (route.kind === "redirect") {
      url.hostname = route.to;
      return Response.redirect(url.toString(), 301);
    }
    if (route.kind === "not-found") {
      return new Response("Not Found", { status: 404 });
    }
    // Avatars and covers on every host (creator pages, OG crawlers), without a session lookup.
    // A creator host serves only its own workspace's.
    if (url.pathname.startsWith("/_img/")) return serveImage(request, env, route.site);

    const context = new RouterContextProvider();
    context.set(siteContext, route.site);
    if (route.site.kind !== "dashboard") return requestHandler(request, context);

    // Sessions live only on app.<root>: resolve the user and workspace once, before any loader runs.
    // If D1 fails, the visitor is treated as signed out (keeping the cookie) instead of every
    // dashboard URL answering 500.
    let session: Awaited<ReturnType<typeof loadSession>>;
    try {
      session = await loadSession(getDb(env.DB), request);
    } catch (error) {
      console.error("session lookup failed", error);
      session = { user: null, tenant: null, setCookie: null };
    }
    context.set(userContext, session.user);
    context.set(tenantContext, session.tenant);
    const response = await requestHandler(request, context);
    // A route that set the session cookie itself (sign-in, sign-out) wins over the refresh.
    const routeSetsSession = response.headers
      .getSetCookie()
      .some((c) => c.startsWith(`${SESSION_COOKIE}=`));
    if (!session.setCookie || routeSetsSession) return response;
    const refreshed = new Response(response.body, response);
    refreshed.headers.append("Set-Cookie", session.setCookie);
    return refreshed;
  },

  // Cron triggers in wrangler.jsonc (staging, production): deletes expired sessions and sessions
  // of soft-deleted users (SPEC §10), and trial uploads never confirmed or
  // removed earlier (SPEC §6.2).
  async scheduled(controller, env) {
    const db = getDb(env.DB);
    // Each sweep runs even if the other fails; the first failure is rethrown so the run shows
    // as failed.
    const results = await Promise.allSettled([
      deleteStaleSessions(db, controller.scheduledTime),
      sweepStaleTrialUploads(env, db, controller.scheduledTime),
    ]);
    const labels = ["session sweep failed", "upload sweep failed"];
    results.forEach((result, i) => {
      if (result.status === "rejected") console.error(labels[i], result.reason);
    });
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  },
} satisfies ExportedHandler<Env>;
