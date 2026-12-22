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
// signed-in user (none when signed out). The Worker checks Origin first.
export async function action({ request, context }: Route.ActionArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  const db = getDb(env.DB);
  const user = new URL(request.url).searchParams.has("all") ? context.get(userContext) : null;
  const setCookie = user ? await endAllSessions(db, user.id) : await endSession(db, request);
  return redirect("/login", { headers: { "Set-Cookie": setCookie } });
}
