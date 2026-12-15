import { env } from "cloudflare:workers";
import { redirect } from "react-router";

import { siteContext } from "~/lib/site";
import { getDb } from "~/server/db/client";
import { logError } from "~/server/log";
import { clearOAuthCookie } from "~/server/oauth-state";
import {
  AccountLinkedElsewhereError,
  SignInConflictError,
  signInWithProvider,
} from "~/server/repo/users";
import { endSession, startSession, userContext } from "~/server/session";
import { completeXSignIn, xConfig, XSignInError } from "~/server/x";

import type { Route } from "./+types/auth-x-callback";

// The error's kind, code and status only: causes can carry X profile data (personal data).
function logFailure(reason: string, cause: unknown) {
  const { name, message } = cause instanceof Error ? cause : { name: "response", message: "" };
  const detail = cause instanceof Error && "code" in cause ? String(cause.code) : undefined;
  const status = cause instanceof Error && "status" in cause ? Number(cause.status) : undefined;
  logError("x sign-in failed", undefined, { reason, name, code: detail, status, message });
}

const fail = (code: string) =>
  redirect(`/login?error=${code}`, { headers: { "Set-Cookie": clearOAuthCookie() } });

// GET /auth/x/callback: X sends the browser back here. Success replaces any current session with
// a new one and returns to `redirectTo`; any failure goes to /login with an error code, never a
// 500. Every response clears the `__Host-oauth` cookie.
export async function loader({ request, context }: Route.LoaderArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  const config = xConfig(env);
  if (!config) return fail("unavailable");
  try {
    const currentUserId = context.get(userContext)?.id ?? null;
    const flow = await completeXSignIn(env.KV, config, request, currentUserId);
    const db = getDb(env.DB);
    const userId = await signInWithProvider(db, flow.profile, flow.linkUserId);
    // The old session row goes; its cookie is overwritten by the new one.
    await endSession(db, request);
    const headers = new Headers({ "Set-Cookie": await startSession(db, userId) });
    headers.append("Set-Cookie", clearOAuthCookie());
    return redirect(flow.redirectTo, { headers });
  } catch (error) {
    if (error instanceof AccountLinkedElsewhereError) return fail("linked_elsewhere");
    if (error instanceof SignInConflictError) return fail("try_again");
    if (error instanceof XSignInError) {
      if (error.code === "provider_failed" || error.code === "x_api_refused") {
        logFailure(error.code, error.cause);
      }
      return fail(error.code);
    }
    throw error;
  }
}
