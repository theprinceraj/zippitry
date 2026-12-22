import { env } from "cloudflare:workers";
import { redirect } from "react-router";

import { GoogleIcon, XIcon } from "~/components/icons";
import { LockScene } from "~/components/lock-scene";
import { Logo } from "~/components/logo";
import { Button } from "~/components/ui/button";
import { isDevLoginEnabled } from "~/lib/dev-ui";
import { claimedHandle } from "~/lib/handle";
import { siteContext } from "~/lib/site";
import { googleConfig } from "~/server/google";
import { safeRedirectPath, userContext } from "~/server/session";
import { xConfig } from "~/server/x";

import type { Route } from "./+types/login";

// `?error=` codes set by the sign-in callbacks and start routes.
const ERRORS: Record<string, string> = {
  cancelled: "Sign-in was cancelled. You can try again.",
  bad_state: "That sign-in attempt expired or was already used. Please start again.",
  provider_failed: "We couldn't complete sign-in with the provider. Please try again.",
  unavailable: "That sign-in option isn't available yet.",
  linked_elsewhere: "That account is already linked to another Zippitry account.",
  try_again: "Sign-in didn't finish. Please try again.",
  x_api_refused:
    "X turned down our request for your profile, so we couldn't sign you in with X. This is a limit on our X app, not a problem with your account. Please try again later or continue with Google.",
};

// `/login?redirectTo=/path` on app.<root> only. The homepage's name box sends `?handle=` instead: that
// goes to onboarding, which passes creators who already have a workspace on to the dashboard.
export function loader({ request, context }: Route.LoaderArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  const params = new URL(request.url).searchParams;
  const claimed = claimedHandle(params);
  const redirectTo = safeRedirectPath(
    params.get("redirectTo") ??
      (claimed ? `/onboarding?handle=${encodeURIComponent(claimed)}` : null),
  );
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
    x: xConfig(env) !== null,
    devLogin: isDevLoginEnabled(import.meta.env, env.ROOT_DOMAIN),
  };
}

export const meta: Route.MetaFunction = () => [{ title: "Sign in · Zippitry" }];

export default function Login({
  loaderData: { redirectTo, error, google, x, devLogin },
}: Route.ComponentProps) {
  const back = redirectTo === "/" ? "" : `?redirectTo=${encodeURIComponent(redirectTo)}`;
  return (
    <div className="flex min-h-dvh flex-col lg:grid lg:grid-cols-2">
      <main className="flex flex-1 flex-col px-6 py-8 sm:px-12 lg:px-20 lg:py-10">
        <Logo className="h-10 self-start" />
        <div className="mx-auto w-full max-w-md py-8 lg:my-auto">
          <h1 className="text-5xl font-bold tracking-tighter sm:text-6xl">Sign in</h1>
          <p className="mt-3 text-lg text-muted">New here? This creates your account too.</p>
          {error && (
            <p role="alert" className="mt-3 text-danger">
              {error}
            </p>
          )}
          <div className="mt-8 grid gap-3">
            {/* A plain form: the start route redirects off-site, so this is a full navigation. */}
            <form method="get" action="/auth/google" className="grid">
              <input type="hidden" name="redirectTo" value={redirectTo} />
              <Button type="submit" variant="secondary" size="lg" disabled={!google}>
                <GoogleIcon />
                Continue with Google
              </Button>
            </form>
            {!google && <p className="text-sm text-muted">Google sign-in isn't set up yet.</p>}
            <form method="get" action="/auth/x" className="grid">
              <input type="hidden" name="redirectTo" value={redirectTo} />
              <Button type="submit" variant="secondary" size="lg" disabled={!x}>
                <XIcon className="size-4.5" />
                Continue with X
              </Button>
            </form>
            {!x && <p className="text-sm text-muted">X sign-in isn't set up yet.</p>}
          </div>
          {devLogin && (
            <p className="mt-6 text-sm text-muted">
              <a className="underline" href={`/_dev/login${back}`}>
                Dev sign-in
              </a>{" "}
              (local dev only)
            </p>
          )}
        </div>
      </main>
      {/* On phones only the lock's face shows, above the form. */}
      <div className="order-first flex h-56 justify-center overflow-hidden bg-tint sm:h-72 lg:order-none lg:h-dvh lg:items-end">
        <LockScene className="w-80 self-start sm:w-96 lg:w-full lg:max-w-[min(40rem,80dvh)] lg:self-end" />
      </div>
    </div>
  );
}
