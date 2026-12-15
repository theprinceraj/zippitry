import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import * as oauth from "oauth4webapi";
import { RouterContextProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getDb } from "~/server/db/client";
import { authAccounts, users } from "~/server/db/schema";
import { googleConfig } from "~/server/google";
import {
  OAUTH_STATE_TTL_SECONDS,
  type OAuthState,
  saveOAuthState,
  takeOAuthState,
} from "~/server/oauth-state";
import { AccountLinkedElsewhereError, signInWithProvider } from "~/server/repo/users";
import { requireUser, safeRedirectPath, startSession, userContext } from "~/server/session";

const db = getDb(env.DB);
const APP = "http://app.localhost";
const CLIENT_ID = "test-client.apps.googleusercontent.com";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

const tokenFrom = (setCookie: string | null | undefined) =>
  /^__Host-session=([^;]*)/.exec(setCookie ?? "")?.[1] ?? "";

// `token`: the session cookie; `oauth`: the __Host-oauth cookie the start route set.
type Cookies = { token?: string; oauth?: string | null };

function fetchApp(path: string, { token, oauth: oauthCookie }: Cookies = {}) {
  const cookies = [];
  if (token) cookies.push(`__Host-session=${token}`);
  if (oauthCookie) cookies.push(`__Host-oauth=${oauthCookie}`);
  const headers = new Headers();
  if (cookies.length) headers.set("Cookie", cookies.join("; "));
  return exports.default.fetch(`${APP}${path}`, { redirect: "manual", headers });
}

// A test RS256 key, like Google's, to sign ID tokens with WebCrypto.
const keys = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const b64json = (value: object) => b64url(new TextEncoder().encode(JSON.stringify(value)));

async function idToken(claims: Record<string, unknown>) {
  const input = `${b64json({ alg: "RS256", kid: "test", typ: "JWT" })}.${b64json(claims)}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    keys.privateKey,
    new TextEncoder().encode(input),
  );
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

// The nonce of the latest flow: Google puts it in the ID token, so the mock does too.
let lastNonce: string | null = null;

// Starts a flow through /auth/google and returns the state and nonce Google would echo back.
async function startFlow(redirectTo?: string, token?: string) {
  const query = redirectTo ? `?redirectTo=${encodeURIComponent(redirectTo)}` : "";
  const res = await fetchApp(`/auth/google${query}`, { token });
  expect(res.status).toBe(302);
  const url = new URL(res.headers.get("Location") ?? "");
  lastNonce = url.searchParams.get("nonce");
  const state = url.searchParams.get("state") ?? "";
  expect(res.headers.get("Set-Cookie")).toBe(
    `__Host-oauth=${state}; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax`,
  );
  return { url, state, nonce: lastNonce };
}

// Mocks Google's token endpoint with an ID token built from `claims` (on top of valid defaults).
function mockTokenEndpoint(claims: Record<string, unknown> = {}, status = 200) {
  const requests: URLSearchParams[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== TOKEN_ENDPOINT) throw new Error(`unexpected fetch ${url}`);
    // oauth4webapi sends the token request body as URLSearchParams.
    if (init?.body instanceof URLSearchParams) requests.push(init.body);
    if (status !== 200) return Response.json({ error: "invalid_grant" }, { status });
    const now = Math.floor(Date.now() / 1000);
    const id_token = await idToken({
      iss: "https://accounts.google.com",
      aud: CLIENT_ID,
      sub: "google-sub-1",
      iat: now,
      exp: now + 3600,
      email: "shara@example.com",
      email_verified: true,
      name: "Shara",
      picture: "https://lh3.googleusercontent.com/a/shara",
      nonce: lastNonce,
      ...claims,
    });
    return Response.json({ access_token: "at", token_type: "Bearer", expires_in: 3599, id_token });
  });
  return { spy, requests };
}

// Sends the browser's __Host-oauth cookie (by default the one for the query's state).
async function callback(query: string, cookies: Cookies = {}) {
  const oauthCookie =
    cookies.oauth === undefined ? new URLSearchParams(query).get("state") : cookies.oauth;
  const res = await fetchApp(`/auth/google/callback?${query}`, { ...cookies, oauth: oauthCookie });
  const setCookies = res.headers.getSetCookie();
  // Every callback response clears the flow cookie.
  expect(setCookies).toContain("__Host-oauth=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax");
  const cookie = setCookies.find((c) => c.startsWith("__Host-session=")) ?? null;
  return { res, location: res.headers.get("Location"), cookie };
}

// A callback request as the store sees it.
const callbackRequest = (state: string, cookieState: string | null = state) =>
  new Request(`${APP}/auth/google/callback?state=${encodeURIComponent(state)}`, {
    headers: cookieState ? { Cookie: `__Host-oauth=${cookieState}` } : {},
  });

const accountsFor = (sub: string) =>
  db.select().from(authAccounts).where(eq(authAccounts.providerUserId, sub));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("safeRedirectPath", () => {
  it("keeps same-origin paths and rejects everything else", () => {
    expect(safeRedirectPath("/settings?tab=1#x")).toBe("/settings?tab=1#x");
    for (const bad of [
      null,
      "",
      "settings",
      "https://evil.com",
      "//evil.com",
      "/\\evil.com",
      "/\t/evil.com",
      "javascript:alert(1)",
      // Dot segments and encoded dots that collapse to "//evil.com" while parsing.
      "/.//evil.com",
      "/..//evil.com",
      "/a/..//evil.com",
      "/%2e//evil.com",
      "/%2E%2E//evil.com",
      "/./\\evil.com",
      "/a/../\\evil.com",
      // Inputs the URL parser rejects outright fall back too, instead of throwing.
      "/\t/",
      "/\n/",
    ]) {
      expect(safeRedirectPath(bad)).toBe("/");
    }
  });

  it("is idempotent and never returns a protocol-relative path", () => {
    const inputs = ["/settings", "/a/./b", "/a/%2e%2e/b?x=//y", "/.//evil.com", "/%2e/\\x"];
    for (const prefix of ["/", "/.", "/..", "/a/..", "/%2e", "/%2E%2E", "/./", "/\t"]) {
      for (const rest of ["/evil.com", "\\evil.com", "//evil.com", "x"]) inputs.push(prefix + rest);
    }
    for (const input of inputs) {
      const out = safeRedirectPath(input);
      expect(out.startsWith("/")).toBe(true);
      expect(out.startsWith("//") || out.startsWith("/\\")).toBe(false);
      expect(safeRedirectPath(out)).toBe(out);
    }
  });
});

describe("requireUser", () => {
  it("sends signed-out visitors to /login with the current path", () => {
    const context = new RouterContextProvider();
    context.set(userContext, null);
    let location: string | null = null;
    try {
      requireUser(context, new Request(`${APP}/resources/1?tab=gates`));
    } catch (error) {
      if (error instanceof Response) location = error.headers.get("Location");
    }
    expect(location).toBe("/login?redirectTo=%2Fresources%2F1%3Ftab%3Dgates");
  });
});

const take = (req: Request) => takeOAuthState(env.KV, "google", req, null);

describe("OAuth state store", () => {
  it("stores the flow for 10 minutes and returns it only once", async () => {
    const put = vi.spyOn(env.KV, "put");
    const flow: OAuthState = {
      provider: "google",
      codeVerifier: "v",
      nonce: "n",
      redirectTo: "/",
      linkUserId: null,
    };
    const { state, setCookie } = await saveOAuthState(env.KV, flow);
    expect(put).toHaveBeenCalledWith(expect.stringContaining(state), JSON.stringify(flow), {
      expirationTtl: OAUTH_STATE_TTL_SECONDS,
    });
    expect(OAUTH_STATE_TTL_SECONDS).toBe(600);
    expect(setCookie).toBe(
      `__Host-oauth=${state}; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax`,
    );
    expect(await takeOAuthState(env.KV, "google", callbackRequest(state), null)).toEqual(flow);
    expect(await takeOAuthState(env.KV, "google", callbackRequest(state), null)).toBeNull();
  });

  it("rejects an unknown, missing or over-long state, and another provider's", async () => {
    expect(await take(callbackRequest("nope"))).toBeNull();
    expect(await take(new Request(`${APP}/auth/google/callback`))).toBeNull();
    const get = vi.spyOn(env.KV, "get");
    expect(await take(callbackRequest("a".repeat(129)))).toBeNull();
    expect(get).not.toHaveBeenCalled();
    const { state } = await saveOAuthState(env.KV, {
      provider: "x",
      codeVerifier: "v",
      redirectTo: "/",
      linkUserId: null,
    });
    expect(await take(callbackRequest(state))).toBeNull();
  });

  it("binds the flow to the browser's cookie and to the user signed in at the start", async () => {
    const flow: OAuthState = {
      provider: "google",
      codeVerifier: "v",
      redirectTo: "/",
      linkUserId: "user-a",
    };
    const { state } = await saveOAuthState(env.KV, flow);
    expect(
      await takeOAuthState(env.KV, "google", callbackRequest(state, null), "user-a"),
    ).toBeNull();
    expect(
      await takeOAuthState(env.KV, "google", callbackRequest(state, "other"), "user-a"),
    ).toBeNull();
    // A cookie mismatch leaves the flow alone; a user mismatch consumes it.
    expect(await takeOAuthState(env.KV, "google", callbackRequest(state), "user-b")).toBeNull();
    expect(await takeOAuthState(env.KV, "google", callbackRequest(state), "user-a")).toBeNull();
  });
});

describe("/auth/google", () => {
  it("redirects to Google with PKCE, state and nonce, and a redirect URI from the request origin", async () => {
    const { url, state, nonce } = await startFlow("/settings");
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const params = url.searchParams;
    expect(params.get("client_id")).toBe(CLIENT_ID);
    expect(params.get("redirect_uri")).toBe(`${APP}/auth/google/callback`);
    expect(params.get("response_type")).toBe("code");
    expect(params.get("scope")).toBe("openid email profile");
    expect(params.get("code_challenge_method")).toBe("S256");

    const flow = await takeOAuthState(env.KV, "google", callbackRequest(state), null);
    expect(flow).toMatchObject({
      provider: "google",
      nonce,
      redirectTo: "/settings",
      linkUserId: null,
    });
    expect(params.get("code_challenge")).toBe(
      await oauth.calculatePKCECodeChallenge(flow?.codeVerifier ?? ""),
    );
  });

  it("drops an unsafe redirectTo", async () => {
    const { state } = await startFlow("//evil.com");
    expect(await takeOAuthState(env.KV, "google", callbackRequest(state), null)).toMatchObject({
      redirectTo: "/",
    });
  });

  it("is a 404 off app.<root>", async () => {
    const res = await exports.default.fetch("http://localhost/auth/google", { redirect: "manual" });
    expect(res.status).toBe(404);
  });
});

describe("/auth/google/callback", () => {
  it("creates a user and auth account, starts a session and returns to redirectTo", async () => {
    const { state } = await startFlow("/settings");
    const { requests } = mockTokenEndpoint({ sub: "new-sub" });
    const { location, cookie } = await callback(`code=abc&state=${state}`);
    expect(location).toBe("/settings");

    expect(requests[0].get("code")).toBe("abc");
    expect(requests[0].get("redirect_uri")).toBe(`${APP}/auth/google/callback`);
    expect(requests[0].get("code_verifier")).toMatch(/^[\w-]{43}$/);
    expect(requests[0].get("client_secret")).toBe("test-client-secret");

    const [account] = await accountsFor("new-sub");
    expect(account.provider).toBe("google");
    const [user] = await db.select().from(users).where(eq(users.id, account.userId));
    expect(user).toMatchObject({
      email: "shara@example.com",
      name: "Shara",
      avatarUrl: "https://lh3.googleusercontent.com/a/shara",
    });

    // Signed in, without a workspace yet: onboarding, with the name prefilled.
    const onboarding = await fetchApp("/onboarding", { token: tokenFrom(cookie) });
    expect(await onboarding.text()).toContain('value="Shara"');
  });

  it("signs a returning user in to the same user, without new rows", async () => {
    const first = await startFlow();
    mockTokenEndpoint({ sub: "returning-sub", email: "returning@example.com" });
    await callback(`code=a&state=${first.state}`);
    const second = await startFlow();
    const { location, cookie } = await callback(`code=b&state=${second.state}`);
    expect(location).toBe("/");
    expect(tokenFrom(cookie)).not.toBe("");
    expect(await accountsFor("returning-sub")).toHaveLength(1);
  });

  it("links Google to the signed-in user", async () => {
    const [me] = await db.insert(users).values({ name: "Me" }).returning();
    const token = tokenFrom(await startSession(db, me.id));
    const { state } = await startFlow(undefined, token);
    mockTokenEndpoint({ sub: "link-sub", email: "link@example.com" });
    const { location, cookie } = await callback(`code=a&state=${state}`, { token });
    expect(location).toBe("/");
    const [account] = await accountsFor("link-sub");
    expect(account.userId).toBe(me.id);
    // The old session is replaced, not kept alongside the new one.
    // Old session: signed out. New one: signed in (no workspace yet, so onboarding).
    expect((await fetchApp("/", { token })).headers.get("Location")).toBe("/login");
    const signedIn = await fetchApp("/", { token: tokenFrom(cookie) });
    expect(signedIn.headers.get("Location")).toBe("/onboarding");
  });

  it("rejects a callback from a browser that did not start the flow", async () => {
    const { state } = await startFlow();
    mockTokenEndpoint({ sub: "csrf-sub" });
    for (const oauthCookie of [null, "someone-elses-state"]) {
      const { location, cookie } = await callback(`code=a&state=${state}`, { oauth: oauthCookie });
      expect(location).toBe("/login?error=bad_state");
      expect(cookie).toBeNull();
    }
    expect(await accountsFor("csrf-sub")).toEqual([]);
  });

  it("rejects a callback when the signed-in user changed since the start", async () => {
    // An attacker's flow, started signed out, opened by a signed-in victim, and vice versa.
    const [victim] = await db.insert(users).values({ name: "Victim" }).returning();
    const token = tokenFrom(await startSession(db, victim.id));
    mockTokenEndpoint({ sub: "switch-sub" });
    const signedOut = await startFlow();
    expect((await callback(`code=a&state=${signedOut.state}`, { token })).location).toBe(
      "/login?error=bad_state",
    );
    const signedIn = await startFlow(undefined, token);
    expect((await callback(`code=a&state=${signedIn.state}`)).location).toBe(
      "/login?error=bad_state",
    );
    expect(await accountsFor("switch-sub")).toEqual([]);
  });

  it("rejects an over-long state", async () => {
    const state = "a".repeat(200);
    expect((await callback(`code=a&state=${state}`)).location).toBe("/login?error=bad_state");
  });

  it("logs only the error's kind, never ID-token claims", async () => {
    const { state } = await startFlow();
    mockTokenEndpoint({ sub: "log-sub", nonce: "wrong", email: "secret@example.com" });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await callback(`code=a&state=${state}`);
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret@example.com");
    const [[logged]] = log.mock.calls as unknown[][];
    expect(typeof logged === "object" && logged ? Object.keys(logged) : []).toEqual([
      "name",
      "code",
      "message",
      "level",
      "event",
      "requestId",
    ]);
  });

  it("does not store an unverified email", async () => {
    const { state } = await startFlow();
    mockTokenEndpoint({ sub: "unverified-sub", email: "u@example.com", email_verified: false });
    await callback(`code=a&state=${state}`);
    const [account] = await accountsFor("unverified-sub");
    const [user] = await db.select().from(users).where(eq(users.id, account.userId));
    expect(user.email).toBeNull();
  });

  it.each([
    ["issuer", { iss: "https://evil.example.com" }],
    ["audience", { aud: "someone-else" }],
    ["expiry", { exp: Math.floor(Date.now() / 1000) - 3600 }],
    ["nonce", { nonce: "wrong" }],
  ])("rejects an ID token with the wrong %s", async (_, claims) => {
    const { state } = await startFlow();
    // Defaults are valid and carry the flow's nonce; each case overrides one claim.
    mockTokenEndpoint({ sub: "rejected-sub", ...claims });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { location, cookie } = await callback(`code=a&state=${state}`);
    expect(location).toBe("/login?error=provider_failed");
    expect(cookie).toBeNull();
    expect(await accountsFor("rejected-sub")).toEqual([]);
  });

  it("rejects an ID token without a nonce", async () => {
    const { state } = await startFlow();
    mockTokenEndpoint({ sub: "no-nonce-sub", nonce: undefined });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await callback(`code=a&state=${state}`)).location).toBe("/login?error=provider_failed");
  });

  it("reports a failed token exchange", async () => {
    const { state } = await startFlow();
    mockTokenEndpoint({}, 400);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await callback(`code=a&state=${state}`)).location).toBe("/login?error=provider_failed");
  });

  it("reports a cancelled sign-in, an unknown state and a reused state", async () => {
    const { state } = await startFlow();
    expect((await callback(`error=access_denied&state=${state}`)).location).toBe(
      "/login?error=cancelled",
    );
    expect((await callback(`code=a&state=unknown`)).location).toBe("/login?error=bad_state");

    const used = await startFlow();
    mockTokenEndpoint({ sub: "reuse-sub" });
    await callback(`code=a&state=${used.state}`);
    expect((await callback(`code=a&state=${used.state}`)).location).toBe("/login?error=bad_state");
  });
});

describe("signInWithProvider", () => {
  it("refuses to link an identity that belongs to another user", async () => {
    const profile = { provider: "google" as const, providerUserId: "taken-sub" };
    await signInWithProvider(db, profile);
    const [other] = await db.insert(users).values({}).returning();
    await expect(signInWithProvider(db, profile, other.id)).rejects.toBeInstanceOf(
      AccountLinkedElsewhereError,
    );
  });

  it("survives two sign-ins of the same new identity at once", async () => {
    const profile = { provider: "google" as const, providerUserId: "race-sub" };
    const [a, b] = await Promise.all([
      signInWithProvider(db, profile),
      signInWithProvider(db, profile),
    ]);
    expect(a).toBe(b);
    expect(await accountsFor("race-sub")).toHaveLength(1);
  });

  it("never links by email and leaves a taken email off the new user", async () => {
    await db.insert(users).values({ email: "dup@example.com" });
    const id = await signInWithProvider(db, {
      provider: "google",
      providerUserId: "dup-sub",
      email: "dup@example.com",
    });
    const [user] = await db.select().from(users).where(eq(users.id, id));
    expect(user.email).toBeNull();
  });

  it("ignores soft-deleted accounts, so the same identity can sign up again", async () => {
    const profile = { provider: "x" as const, providerUserId: "deleted-sub", username: "shara" };
    const first = await signInWithProvider(db, profile);
    await db
      .update(authAccounts)
      .set({ deletedAt: new Date() })
      .where(eq(authAccounts.userId, first));
    await db.update(users).set({ deletedAt: new Date() }).where(eq(users.id, first));
    expect(await signInWithProvider(db, profile)).not.toBe(first);
  });
});

describe("/login", () => {
  it("shows a callback error instead of failing", async () => {
    const res = await fetchApp("/login?error=cancelled");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Sign-in was cancelled.");
  });

  it("does not read Object.prototype for unknown error codes", async () => {
    for (const code of ["constructor", "__proto__", "toString"]) {
      const res = await fetchApp(`/login?error=${code}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Sign-in failed. Please try again.");
    }
  });

  it("enables Google when configured and keeps redirectTo for the start route", async () => {
    const html = await (await fetchApp("/login?redirectTo=%2Fsettings")).text();
    expect(html).toContain('action="/auth/google"');
    expect(html).toContain('value="/settings"');
    expect(html).not.toContain("Google sign-in isn&#x27;t set up yet.");
  });

  it("treats Google as unavailable without both credentials", () => {
    expect(googleConfig({ GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "s" })).toBeNull();
    expect(googleConfig({ GOOGLE_CLIENT_ID: "id" })).toBeNull();
    expect(googleConfig({ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "s" })).toEqual({
      clientId: "id",
      clientSecret: "s",
    });
  });

  it("sends a signed-in user to redirectTo", async () => {
    const [me] = await db.insert(users).values({}).returning();
    const token = tokenFrom(await startSession(db, me.id));
    const res = await fetchApp("/login?redirectTo=%2Fsettings", { token });
    expect(res.headers.get("Location")).toBe("/settings");
  });
});
