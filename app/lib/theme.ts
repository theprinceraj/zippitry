// Theme preference lives in a first-party functional cookie. "system" is the absence of the cookie,
// so prefers-color-scheme decides in CSS and the server never has to guess.
export type Theme = "light" | "dark";
export type ThemePreference = Theme | "system";

export const THEME_COOKIE = "theme";
// Shared by the toggle and the root Layout, which reads the in-flight choice to apply it at once.
export const THEME_FETCHER_KEY = "theme";
const ONE_YEAR = 60 * 60 * 24 * 365;

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "light" || value === "dark" || value === "system";
}

/** The theme from a Cookie header, or null for System. Anything but exactly "light" or "dark" is ignored. */
export function parseThemeCookie(cookieHeader: string | null): Theme | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1 || part.slice(0, eq).trim() !== THEME_COOKIE) continue;
    const value = part.slice(eq + 1).trim();
    return value === "light" || value === "dark" ? value : null;
  }
  return null;
}

/** Set-Cookie value that stores the preference, or deletes the cookie for "system". */
export function serializeThemeCookie(preference: ThemePreference, secure: boolean): string {
  // Host-only (no Domain) until host routing (#6) decides whether app.<root> and <handle>.<root> share it.
  const attrs = ["Path=/", "SameSite=Lax", "HttpOnly"];
  if (secure) attrs.push("Secure");
  return preference === "system"
    ? [`${THEME_COOKIE}=`, "Max-Age=0", ...attrs].join("; ")
    : [`${THEME_COOKIE}=${preference}`, `Max-Age=${ONE_YEAR}`, ...attrs].join("; ");
}

/** Secure everywhere except plain-http localhost dev, where browsers may drop Secure cookies. */
export function isSecureRequest(url: URL): boolean {
  const localhost = url.hostname === "localhost" || url.hostname.endsWith(".localhost");
  return !(url.protocol === "http:" && localhost);
}

/**
 * A same-origin path to return to: the form's redirectTo if it is a relative path on this origin,
 * else the Referer if it is on this origin, else "/". Never an absolute or protocol-relative URL.
 */
export function safeRedirectPath(
  redirectTo: unknown,
  referer: string | null,
  requestUrl: URL,
): string {
  if (typeof redirectTo === "string" && /^\/(?![/\\])/.test(redirectTo)) {
    const path = sameOriginPath(redirectTo, requestUrl);
    if (path) return path;
  }
  if (referer) {
    const path = sameOriginPath(referer, requestUrl);
    if (path) return path;
  }
  return "/";
}

// Resolving first matters: the URL parser drops tabs/newlines, so "/\t/evil.com" becomes "//evil.com".
// Dot segments and %2e collapse while parsing too ("/.//evil.com"), so the result is checked again.
function sameOriginPath(target: string, requestUrl: URL): string | null {
  let url: URL;
  try {
    url = new URL(target, requestUrl.origin);
  } catch {
    return null;
  }
  if (url.origin !== requestUrl.origin) return null;
  const path = url.pathname + url.search + url.hash;
  return /^\/[/\\]/.test(path) ? null : path;
}
