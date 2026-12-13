import { createRequestHandler, RouterContextProvider } from "react-router";

import { routeHost, siteContext } from "~/lib/site";

const requestHandler = createRequestHandler(
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE,
);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = routeHost(url.hostname, env.ROOT_DOMAIN);

    if (route.kind === "redirect") {
      url.hostname = route.to;
      return Response.redirect(url.toString(), 301);
    }
    if (route.kind === "not-found") {
      return new Response("Not Found", { status: 404 });
    }

    const context = new RouterContextProvider();
    context.set(siteContext, route.site);
    return requestHandler(request, context);
  },
} satisfies ExportedHandler<Env>;
