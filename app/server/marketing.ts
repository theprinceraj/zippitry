// The marketing site's pages and crawler files (SPEC §8). Every other host answers the 404 of an
// unknown page.
import { env } from "cloudflare:workers";
import type { LoaderFunctionArgs } from "react-router";

import type { MarketingData } from "~/lib/marketing-meta";
import { marketingUrls, siteContext } from "~/lib/site";

export function marketingLoader({
  context,
  request,
}: Pick<LoaderFunctionArgs, "context" | "request">): MarketingData {
  if (context.get(siteContext).kind !== "marketing") {
    throw new Response("Not Found", { status: 404 });
  }
  const urls = marketingUrls(request.url, env.ROOT_DOMAIN);
  // Routes match in any case and with a trailing slash; each page has one canonical URL.
  const path = new URL(request.url).pathname.replace(/\/+$/, "").toLowerCase();
  return { ...urls, canonical: new URL(path || "/", urls.home).toString() };
}

export function textFile(body: string, contentType = "text/plain"): Response {
  return new Response(body, {
    headers: {
      "Content-Type": `${contentType}; charset=utf-8`,
      "Cache-Control": "public, max-age=3600",
    },
  });
}
