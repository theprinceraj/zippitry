import { env } from "cloudflare:workers";
import { redirect } from "react-router";

import { siteContext } from "~/lib/site";
import { googleAuthorizationUrl, googleConfig } from "~/server/google";
import { safeRedirectPath, userContext } from "~/server/session";

import type { Route } from "./+types/auth-google";

// GET /auth/google?redirectTo=/path on app.<root>: sends the browser to Google's consent screen.
// When someone is signed in, the flow links Google to them instead of signing in.
export async function loader({ request, context }: Route.LoaderArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  const config = googleConfig(env);
  if (!config) return redirect("/login?error=unavailable");
  const redirectTo = safeRedirectPath(new URL(request.url).searchParams.get("redirectTo"));
  const linkUserId = context.get(userContext)?.id ?? null;
  const { url, setCookie } = await googleAuthorizationUrl(
    env.KV,
    config,
    request.url,
    redirectTo,
    linkUserId,
  );
  return redirect(url, { headers: { "Set-Cookie": setCookie } });
}
