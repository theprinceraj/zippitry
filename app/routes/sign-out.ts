import { env } from "cloudflare:workers";
import { redirect } from "react-router";

import { siteContext } from "~/lib/site";
import { getDb } from "~/server/db/client";
import { endSession } from "~/server/session";

import type { Route } from "./+types/sign-out";

// GET has nothing to show; signing out is a POST so a link or prefetch cannot do it.
export function loader() {
  throw new Response("Not Found", { status: 404 });
}

// POST /sign-out: deletes the session row and clears the cookie. The Worker checks Origin first.
export async function action({ request, context }: Route.ActionArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  const setCookie = await endSession(getDb(env.DB), request);
  return redirect("/login", { headers: { "Set-Cookie": setCookie } });
}
