import { replace } from "react-router";

import {
  isSecureRequest,
  isThemePreference,
  safeRedirectPath,
  serializeThemeCookie,
} from "~/lib/theme";

import type { Route } from "./+types/theme";

// GET has nothing to show.
export function loader() {
  throw new Response("Not Found", { status: 404 });
}

// POST /_theme: theme=light|dark|system, redirectTo=<path>. Sets or clears the cookie, then goes back.
// replace(), not redirect(): a fetcher submission must not add a history entry per click.
export async function action({ request }: Route.ActionArgs) {
  const url = new URL(request.url);
  // CSRF (SPEC §10): SameSite plus an Origin check on mutations.
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) {
    throw new Response("Forbidden", { status: 403 });
  }

  const form = await request.formData();
  const theme = form.get("theme");
  if (!isThemePreference(theme)) {
    throw new Response("Bad Request", { status: 400 });
  }

  const to = safeRedirectPath(form.get("redirectTo"), request.headers.get("Referer"), url);
  return replace(to, {
    headers: { "Set-Cookie": serializeThemeCookie(theme, isSecureRequest(url)) },
  });
}
