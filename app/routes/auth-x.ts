import { env } from "cloudflare:workers";
import { redirect } from "react-router";

import { siteContext } from "~/lib/site";
import { safeRedirectPath, userContext } from "~/server/session";
import { xAuthorizationUrl, xConfig } from "~/server/x";

import type { Route } from "./+types/auth-x";

// GET /auth/x?redirectTo=/path on app.<root>: sends the browser to X's consent screen.
// When someone is signed in, the flow links X to them instead of signing in.
export async function loader({ request, context }: Route.LoaderArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  const config = xConfig(env);
  if (!config) return redirect("/login?error=unavailable");
  const redirectTo = safeRedirectPath(new URL(request.url).searchParams.get("redirectTo"));
  const linkUserId = context.get(userContext)?.id ?? null;
  const { url, setCookie } = await xAuthorizationUrl(
    env.KV,
    config,
    request.url,
    redirectTo,
    linkUserId,
  );
  return redirect(url, { headers: { "Set-Cookie": setCookie } });
}
