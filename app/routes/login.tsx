import { env } from "cloudflare:workers";
import { redirect } from "react-router";

import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { isDevLoginEnabled } from "~/lib/dev-ui";
import { siteContext } from "~/lib/site";
import { googleConfig } from "~/server/google";
import { safeRedirectPath, userContext } from "~/server/session";

import type { Route } from "./+types/login";

// `?error=` codes set by the sign-in callbacks and start routes.
const ERRORS: Record<string, string> = {
  cancelled: "Sign-in was cancelled. You can try again.",
  bad_state: "That sign-in attempt expired or was already used. Please start again.",
  provider_failed: "We couldn't complete sign-in with the provider. Please try again.",
  unavailable: "That sign-in option isn't available yet.",
  linked_elsewhere: "That account is already linked to another Zippitry account.",
  try_again: "Sign-in didn't finish. Please try again.",
};

// `/login?redirectTo=/path` on app.<root> only. X is wired up by its own issue.
export function loader({ request, context }: Route.LoaderArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  const params = new URL(request.url).searchParams;
  const redirectTo = safeRedirectPath(params.get("redirectTo"));
  const code = params.get("error");
  // A signed-in user is sent on, unless a callback (e.g. linking) came back with an error.
  if (context.get(userContext) && !code) throw redirect(redirectTo);
  return {
    redirectTo,
    // hasOwn: "constructor" or "__proto__" must not read Object.prototype.
    error: code
      ? Object.hasOwn(ERRORS, code)
        ? ERRORS[code]
        : "Sign-in failed. Please try again."
      : null,
    google: googleConfig(env) !== null,
    devLogin: isDevLoginEnabled(import.meta.env, env.ROOT_DOMAIN),
  };
}

export const meta: Route.MetaFunction = () => [{ title: "Sign in · Zippitry" }];

export default function Login({
  loaderData: { redirectTo, error, google, devLogin },
}: Route.ComponentProps) {
  const back = redirectTo === "/" ? "" : `?redirectTo=${encodeURIComponent(redirectTo)}`;
  return (
    <main className="mx-auto max-w-sm p-8">
      <Card>
        <h1 className="text-2xl font-semibold">Sign in</h1>
        {error && (
          <p role="alert" className="mt-2 text-sm text-danger">
            {error}
          </p>
        )}
        <div className="mt-6 grid gap-3">
          {/* A plain form: the start route redirects off-site, so this is a full navigation. */}
          <form method="get" action="/auth/google" className="grid">
            <input type="hidden" name="redirectTo" value={redirectTo} />
            <Button type="submit" variant="secondary" disabled={!google}>
              Continue with Google
            </Button>
          </form>
          {!google && <p className="text-sm text-muted">Google sign-in isn't set up yet.</p>}
          <Button variant="secondary" disabled>
            Continue with X
          </Button>
          <p className="text-sm text-muted">Sign-in with X opens soon.</p>
        </div>
        {devLogin && (
          <p className="mt-6 text-sm text-muted">
            <a className="underline" href={`/_dev/login${back}`}>
              Dev sign-in
            </a>{" "}
            (local dev only)
          </p>
        )}
      </Card>
    </main>
  );
}
