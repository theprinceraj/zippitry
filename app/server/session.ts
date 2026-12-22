// Signed-in state on app.<root> (SPEC §10): the `__Host-session` cookie and its D1 row.
import { createContext, redirect, type RouterContextProvider } from "react-router";

import type { Db } from "./db/client";
import { tenantScope, type TenantScope } from "./repo/scope";
import {
  createSession,
  deleteSession,
  deleteUserSessions,
  findSession,
  type SessionTenant,
  type SessionUser,
} from "./repo/sessions";

// `__Host-`: the browser only accepts it with Secure, Path=/ and no Domain, so it stays on app.<root>.
// Chrome and Firefox accept Secure cookies on http://*.localhost, so local dev keeps Secure too.
export const SESSION_COOKIE = "__Host-session";

function sessionCookie(token: string, expiresAt: Date, now = Date.now()): string {
  const maxAge = Math.ceil((expiresAt.getTime() - now) / 1000);
  return `${SESSION_COOKIE}=${token}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

export const clearSessionCookie = () =>
  `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;

export function readCookie(cookieHeader: string | null, name: string): string | null {
  for (const part of cookieHeader?.split(";") ?? []) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

export const readSessionToken = (cookieHeader: string | null) =>
  readCookie(cookieHeader, SESSION_COOKIE);

// For the OAuth callbacks: signs the user in and returns the Set-Cookie value to send.
export async function startSession(db: Db, userId: string): Promise<string> {
  const { token, expiresAt } = await createSession(db, userId);
  return sessionCookie(token, expiresAt);
}

// Ends the request's session, if any, and returns the Set-Cookie value that clears the cookie.
export async function endSession(db: Db, request: Request): Promise<string> {
  const token = readSessionToken(request.headers.get("Cookie"));
  if (token) await deleteSession(db, token);
  return clearSessionCookie();
}

// Run once per dashboard request by the Worker. `setCookie` is set when the sliding expiry
// moved (so the cookie's Max-Age moves too) or when a stale cookie should be cleared.
export async function loadSession(db: Db, request: Request) {
  const token = readSessionToken(request.headers.get("Cookie"));
  if (!token) return { user: null, tenant: null, storageBroken: false, setCookie: null };
  const session = await findSession(db, token);
  if (!session) {
    return {
      user: null,
      tenant: null,
      storageBroken: false,
      setCookie: clearSessionCookie(),
    };
  }
  return {
    user: session.user,
    tenant: session.tenant,
    storageBroken: session.storageStatus === "broken",
    setCookie: session.refreshed ? sessionCookie(token, session.expiresAt) : null,
  };
}

// Ends every session of the user, and returns the Set-Cookie value that clears this one's cookie.
export async function endAllSessions(db: Db, userId: string): Promise<string> {
  await deleteUserSessions(db, userId);
  return clearSessionCookie();
}

// The signed-in user, set by the Worker on app.<root>; null when signed out or on other hosts.
export const userContext = createContext<SessionUser | null>(null);
// The signed-in user's workspace, loaded with the session; null before onboarding.
export const tenantContext = createContext<SessionTenant | null>(null);
// Whether that workspace's own bucket is marked as not working (SPEC §6.4), for the banner.
export const storageBrokenContext = createContext(false);

// Where to go after sign-in: `value` if it is a path on this origin, else "/". Rejects
// absolute URLs and protocol-relative `//host` or `/\host`, which browsers treat as other hosts.
export function safeRedirectPath(value: string | null | undefined): string {
  if (!value?.startsWith("/") || value[1] === "/" || value[1] === "\\") return "/";
  // The URL parser drops tabs and newlines, so "/\t/evil.com" would still become "//evil.com".
  const base = "http://same.invalid";
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return "/";
  }
  if (url.origin !== base) return "/";
  // Dot segments and %2e collapse while parsing: "/.//evil.com" comes out as "//evil.com".
  const path = url.pathname + url.search + url.hash;
  return path.startsWith("//") || path.startsWith("/\\") ? "/" : path;
}

// Loader/action helper for routes that need a signed-in user. Signed-out visitors go to
// /login, which sends them back to `request`'s path once they sign in. Dashboard routes use
// requireWorkspace instead; only sign-in and onboarding routes need a user without a workspace.
export function requireUser(
  context: Readonly<RouterContextProvider>,
  request: Request,
): SessionUser {
  const user = context.get(userContext);
  if (!user) {
    const { pathname, search } = new URL(request.url);
    const back = pathname + search;
    throw redirect(back === "/" ? "/login" : `/login?redirectTo=${encodeURIComponent(back)}`);
  }
  return user;
}

// For dashboard routes: the signed-in creator, their workspace and its scope. Signed-out
// visitors go to /login (as requireUser); a user without a workspace goes to /onboarding.
export function requireWorkspace(
  context: Readonly<RouterContextProvider>,
  request: Request,
): { user: SessionUser; tenant: SessionTenant; scope: TenantScope } {
  const user = requireUser(context, request);
  const tenant = context.get(tenantContext);
  if (!tenant) throw redirect("/onboarding");
  return { user, tenant, scope: tenantScope(tenant.id) };
}

// For every loader and action under /admin (SPEC §8): the signed-in admin, who needs no workspace.
// Anyone else, signed out or on another host (no user there), gets the 404 of an unknown page. The
// role was read with the session for this request, so taking it away works at once.
export function requireAdmin(context: Readonly<RouterContextProvider>): SessionUser {
  const user = context.get(userContext);
  if (user?.platformRole !== "admin") throw new Response("Not Found", { status: 404 });
  return user;
}

// CSRF (SPEC §10): a mutation must come from a page on the same origin. Browsers send Origin on
// every cross-origin POST and on same-origin POSTs, so a missing header is not a browser form
// from another site; SameSite=Lax covers that case.
export function isCrossOriginMutation(request: Request): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return false;
  const origin = request.headers.get("Origin");
  return origin !== null && origin !== new URL(request.url).origin;
}
