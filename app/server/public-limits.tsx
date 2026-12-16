// The limits on what anyone can request without signing in (SPEC §7), applied by workers/app.ts
// before any tenant or session lookup. The paste box, reports and uploads have stricter limits of
// their own, in their actions.
import { matchRoutes } from "react-router";

import stylesheet from "~/app.css?url";
import { TOO_MANY_REQUESTS, TooManyRequests } from "~/components/too-many-requests";
import type { Site } from "~/lib/site";
import { parseThemeCookie } from "~/lib/theme";

import { clientNetwork, isRateLimited } from "./rate-limit";

// `limiter` names its requests a minute for one network; `name` counts each row apart. Without
// `site` a row covers every host. The most specific path wins, as in app/routes.ts.
const PUBLIC_LIMITS: {
  name: string;
  path: string;
  site?: Site["kind"];
  postsOnly?: boolean;
  limiter: `NETWORK_LIMITER_${30 | 120 | 600 | 3000}`;
}[] = [
  { name: "api", path: "/api/*", limiter: "NETWORK_LIMITER_120" },
  { name: "image", path: "/_img/*", limiter: "NETWORK_LIMITER_3000" },
  { name: "sign-in", path: "/auth/:provider", site: "dashboard", limiter: "NETWORK_LIMITER_30" },
  {
    name: "sign-in-callback",
    path: "/auth/:provider/callback",
    site: "dashboard",
    limiter: "NETWORK_LIMITER_30",
  },
  {
    name: "unlock",
    path: "/r/:slug",
    site: "creator",
    postsOnly: true,
    limiter: "NETWORK_LIMITER_120",
  },
  { name: "download", path: "/d/:fileId", site: "creator", limiter: "NETWORK_LIMITER_120" },
  { name: "page", path: "*", site: "creator", limiter: "NETWORK_LIMITER_600" },
];

// The 429 to send, or null when the request may go on.
export async function limitPublicRequest(
  request: Request,
  env: Env,
  site: Site,
): Promise<Response | null> {
  // Cloudflare sets this on every request it proxies. Without it (a zone setting can
  // remove it) all visitors would share one count and lock each other out.
  if (!request.headers.has("CF-Connecting-IP")) return null;
  const { pathname } = new URL(request.url);
  // React Router's route list: no lookup behind it, and its client cannot show a refusal.
  if (pathname === "/__manifest") return null;

  const isPost = request.method !== "GET" && request.method !== "HEAD";
  const rows = PUBLIC_LIMITS.filter(
    (row) =>
      (!row.site || row.site === site.kind) &&
      (!row.postsOnly || isPost) &&
      // workers/app.ts serves images only under this exact prefix; other spellings are pages.
      (row.name !== "image" || pathname.startsWith("/_img/")),
  );
  // Matched as React Router will match it (case, escapes, its client's `.data` form), so another
  // spelling of a path does not escape its limit.
  const path = pathname.replace(/(\/)_\.data$|\.data$/, "$1");
  const row = matchRoutes(rows, path)?.[0].route;
  if (!row) return null;
  if (!(await isRateLimited(env[row.limiter], `${row.name}:${clientNetwork(request)}`))) {
    return null;
  }

  const init = { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "60" } };
  if (row.name === "api") return Response.json({ error: TOO_MANY_REQUESTS }, init);
  // For React Router's client a plain 429 is a route error, which the root ErrorBoundary shows.
  if (row.name === "image" || pathname.endsWith(".data")) {
    return new Response(TOO_MANY_REQUESTS, init);
  }
  return new Response(await page(request), {
    ...init,
    headers: { ...init.headers, "Content-Type": "text/html; charset=utf-8" },
  });
}

// Rendered without the app's routes, whose loaders would do the lookups this limit saves.
async function page(request: Request): Promise<string> {
  // Loaded when first needed, like the app itself, to keep the Worker's startup small.
  const { renderToStaticMarkup } = await import("react-dom/server");
  const html = renderToStaticMarkup(
    <html lang="en" data-theme={parseThemeCookie(request.headers.get("Cookie")) ?? undefined}>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Too many requests · Zippitry</title>
        <link rel="stylesheet" href={stylesheet} />
      </head>
      <body>
        <TooManyRequests />
      </body>
    </html>,
  );
  return `<!DOCTYPE html>${html}`;
}
