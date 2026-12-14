import { env } from "cloudflare:workers";
import { redirect } from "react-router";

import { siteContext } from "~/lib/site";
import { getDb } from "~/server/db/client";
import { completeGoogleSignIn, googleConfig, GoogleSignInError } from "~/server/google";
import { AccountLinkedElsewhereError, signInWithProvider } from "~/server/repo/users";
import { startSession, userContext } from "~/server/session";

import type { Route } from "./+types/auth-google-callback";

// GET /auth/google/callback: Google sends the browser back here. Success starts a session and
// returns to `redirectTo`; any failure goes to /login with an error code, never a 500.
export async function loader({ request, context }: Route.LoaderArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  const config = googleConfig(env);
  if (!config) return redirect("/login?error=unavailable");
  try {
    const { profile, redirectTo } = await completeGoogleSignIn(env.KV, config, request.url);
    const db = getDb(env.DB);
    const userId = await signInWithProvider(db, profile, context.get(userContext)?.id);
    return redirect(redirectTo, { headers: { "Set-Cookie": await startSession(db, userId) } });
  } catch (error) {
    if (error instanceof AccountLinkedElsewhereError)
      return redirect("/login?error=linked_elsewhere");
    if (error instanceof GoogleSignInError) {
      if (error.code === "provider_failed") console.error("google sign-in failed", error.cause);
      return redirect(`/login?error=${error.code}`);
    }
    throw error;
  }
}
