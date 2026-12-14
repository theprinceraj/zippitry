import { createRequestHandler, RouterContextProvider } from "react-router";

import { routeHost, siteContext } from "~/lib/site";
import { getDb } from "~/server/db/client";
import { serveImage } from "~/server/images";
import {
  isCrossOriginMutation,
  loadSession,
  SESSION_COOKIE,
  tenantContext,
  userContext,
} from "~/server/session";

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
    if (url.pathname.startsWith("/_img/")) return serveImage(request, env);

    const context = new RouterContextProvider();
    context.set(siteContext, route.site);
    if (route.site.kind !== "dashboard") return requestHandler(request, context);

    // Sessions live only on app.<root>: resolve the user and workspace once, before any loader runs.
    const session = await loadSession(getDb(env.DB), request);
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
} satisfies ExportedHandler<Env>;
