import { env } from "cloudflare:workers";
import { redirect } from "react-router";

import { siteContext } from "~/lib/site";
import { getDb } from "~/server/db/client";
import { endAllSessions, endSession, userContext } from "~/server/session";

import type { Route } from "./+types/sign-out";

// GET has nothing to show; signing out is a POST so a link or prefetch cannot do it.
export function loader() {
  throw new Response("Not Found", { status: 404 });
}

// POST /sign-out: deletes the session row and clears the cookie; with `?all`, every session of the
// signed-in user. The Worker checks Origin first.
export async function action({ request, context }: Route.ActionArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  const db = getDb(env.DB);
  if (new URL(request.url).searchParams.has("all")) {
    const user = context.get(userContext);
    // An expired session, or a failed lookup: nothing was ended, so don't look as if it was. Signing
    // in leads back to the button.
    if (!user) return redirect("/login?redirectTo=/settings");
    const cleared = await endAllSessions(db, user.id);
    return redirect("/login", { headers: { "Set-Cookie": cleared } });
  }
  const setCookie = await endSession(db, request);
  return redirect("/login", { headers: { "Set-Cookie": setCookie } });
}
