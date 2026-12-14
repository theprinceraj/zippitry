import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import * as oauth from "oauth4webapi";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getDb } from "~/server/db/client";
import { authAccounts, users } from "~/server/db/schema";
import { takeOAuthState } from "~/server/oauth-state";
import { startSession } from "~/server/session";
import { xConfig } from "~/server/x";

const db = getDb(env.DB);
const APP = "http://app.localhost";
const TOKEN_ENDPOINT = "https://api.x.com/2/oauth2/token";
const USERS_ME = "https://api.x.com/2/users/me?user.fields=profile_image_url,name,username";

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

// Starts a flow through /auth/x and returns the state X would echo back.
async function startFlow(redirectTo?: string, token?: string) {
  const query = redirectTo ? `?redirectTo=${encodeURIComponent(redirectTo)}` : "";
  const res = await fetchApp(`/auth/x${query}`, { token });
  expect(res.status).toBe(302);
  const url = new URL(res.headers.get("Location") ?? "");
  const state = url.searchParams.get("state") ?? "";
  expect(res.headers.get("Set-Cookie")).toBe(
    `__Host-oauth=${state}; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax`,
  );
  return { url, state };
}

type Mocked = { status?: number; body?: unknown; headers?: Record<string, string> };

// Mocks X's token endpoint and /2/users/me; each defaults to a valid response for `user`.
function mockX({
  user = {},
  token = {},
  me = {},
}: { user?: Record<string, unknown>; token?: Mocked; me?: Mocked } = {}) {
  const tokenRequests: { body: URLSearchParams; headers: Headers }[] = [];
  const meRequests: Headers[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init?.headers);
    if (url === TOKEN_ENDPOINT) {
      if (init?.body instanceof URLSearchParams) tokenRequests.push({ body: init.body, headers });
      return Response.json(
        token.body ?? { access_token: "x-at", token_type: "bearer", expires_in: 7200 },
        { status: token.status ?? 200, headers: token.headers },
      );
    }
    if (url === USERS_ME) {
      meRequests.push(headers);
      const data = {
        id: "1011",
        username: "shara_dev",
        name: "Shara",
        profile_image_url: "https://pbs.twimg.com/profile_images/1/shara_normal.jpg",
        ...user,
      };
      return Response.json(me.body ?? { data }, { status: me.status ?? 200, headers: me.headers });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  return { tokenRequests, meRequests };
}

// Sends the browser's __Host-oauth cookie (by default the one for the query's state).
async function callback(query: string, cookies: Cookies = {}) {
  const oauthCookie =
    cookies.oauth === undefined ? new URLSearchParams(query).get("state") : cookies.oauth;
  const res = await fetchApp(`/auth/x/callback?${query}`, { ...cookies, oauth: oauthCookie });
  const setCookies = res.headers.getSetCookie();
  // Every callback response clears the flow cookie.
  expect(setCookies).toContain("__Host-oauth=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax");
  const cookie = setCookies.find((c) => c.startsWith("__Host-session=")) ?? null;
  return { res, location: res.headers.get("Location"), cookie };
}

// A callback request as the store sees it.
const callbackRequest = (state: string) =>
  new Request(`${APP}/auth/x/callback?state=${encodeURIComponent(state)}`, {
    headers: { Cookie: `__Host-oauth=${state}` },
  });

const notEnrolled = {
  title: "Client Forbidden",
  type: "https://api.twitter.com/2/problems/client-forbidden",
  reason: "client-not-enrolled",
  detail: "When authenticating requests to the Twitter API v2 endpoints, you must use keys...",
};

const accountsFor = (id: string) =>
  db.select().from(authAccounts).where(eq(authAccounts.providerUserId, id));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("/auth/x", () => {
  it("redirects to X with PKCE, state, the X scopes and a redirect URI from the request origin", async () => {
    const { url, state } = await startFlow("/settings");
    expect(url.origin + url.pathname).toBe("https://x.com/i/oauth2/authorize");
    const params = url.searchParams;
    expect(params.get("client_id")).toBe("test-x-client");
    expect(params.get("redirect_uri")).toBe(`${APP}/auth/x/callback`);
    expect(params.get("response_type")).toBe("code");
    expect(params.get("scope")).toBe("users.read tweet.read");
    expect(params.get("code_challenge_method")).toBe("S256");

    const flow = await takeOAuthState(env.KV, "x", callbackRequest(state), null);
    expect(flow).toMatchObject({ provider: "x", redirectTo: "/settings", linkUserId: null });
    expect(params.get("code_challenge")).toBe(
      await oauth.calculatePKCECodeChallenge(flow?.codeVerifier ?? ""),
    );
  });

  it("is a 404 off app.<root>", async () => {
    const res = await exports.default.fetch("http://localhost/auth/x", { redirect: "manual" });
    expect(res.status).toBe(404);
  });
});

describe("/auth/x/callback", () => {
  it("creates an email-less user with the X username, starts a session and returns to redirectTo", async () => {
    const { state } = await startFlow("/settings");
    const { tokenRequests, meRequests } = mockX({ user: { id: "1005" } });
    const { location, cookie } = await callback(`code=abc&state=${state}`);
    expect(location).toBe("/settings");

    // Confidential client: HTTP Basic auth, no secret in the body.
    const { body, headers } = tokenRequests[0];
    expect(body.get("code")).toBe("abc");
    expect(body.get("redirect_uri")).toBe(`${APP}/auth/x/callback`);
    expect(body.get("code_verifier")).toMatch(/^[\w-]{43}$/);
    expect(body.get("client_secret")).toBeNull();
    expect(headers.get("Authorization")).toBe(`Basic ${btoa("test-x-client:test-x-secret")}`);
    expect(meRequests[0].get("Authorization")).toBe("Bearer x-at");

    const [account] = await accountsFor("1005");
    expect(account).toMatchObject({ provider: "x", username: "shara_dev" });
    const [user] = await db.select().from(users).where(eq(users.id, account.userId));
    expect(user).toMatchObject({
      email: null,
      name: "Shara",
      avatarUrl: "https://pbs.twimg.com/profile_images/1/shara_normal.jpg",
    });

    // Signed in, without a workspace yet: onboarding, with the handle prefilled from X.
    const home = await fetchApp("/", { token: tokenFrom(cookie) });
    expect(home.headers.get("Location")).toBe("/onboarding");
    const onboarding = await fetchApp("/onboarding", { token: tokenFrom(cookie) });
    expect(await onboarding.text()).toContain('value="shara-dev"');
  });

  it("signs a returning user in to the same user and updates a changed username", async () => {
    const first = await startFlow();
    mockX({ user: { id: "1007", username: "old_name" } });
    await callback(`code=a&state=${first.state}`);
    vi.restoreAllMocks();

    const second = await startFlow();
    mockX({ user: { id: "1007", username: "new_name" } });
    const { location, cookie } = await callback(`code=b&state=${second.state}`);
    expect(location).toBe("/");
    expect(tokenFrom(cookie)).not.toBe("");
    const accounts = await accountsFor("1007");
    expect(accounts).toHaveLength(1);
    expect(accounts[0].username).toBe("new_name");
  });

  it("supports several email-less X users side by side", async () => {
    for (const id of ["1003", "1004"]) {
      const { state } = await startFlow();
      mockX({ user: { id } });
      await callback(`code=a&state=${state}`);
      vi.restoreAllMocks();
    }
    const [a] = await accountsFor("1003");
    const [b] = await accountsFor("1004");
    expect(a.userId).not.toBe(b.userId);
  });

  it("links X to the signed-in user", async () => {
    const [me] = await db.insert(users).values({ name: "Me", email: "me@example.com" }).returning();
    const token = tokenFrom(await startSession(db, me.id));
    const { state } = await startFlow(undefined, token);
    mockX({ user: { id: "1002" } });
    const { location, cookie } = await callback(`code=a&state=${state}`, { token });
    expect(location).toBe("/");
    const [account] = await accountsFor("1002");
    expect(account.userId).toBe(me.id);
    // The old session is replaced, not kept alongside the new one.
    // Old session: signed out. New one: signed in (no workspace yet, so onboarding).
    expect((await fetchApp("/", { token })).headers.get("Location")).toBe("/login");
    const signedIn = await fetchApp("/", { token: tokenFrom(cookie) });
    expect(signedIn.headers.get("Location")).toBe("/onboarding");
  });

  it("rejects a callback from a browser that did not start the flow", async () => {
    const { state } = await startFlow();
    mockX({ user: { id: "1001" } });
    for (const oauthCookie of [null, "someone-elses-state"]) {
      const { location, cookie } = await callback(`code=a&state=${state}`, { oauth: oauthCookie });
      expect(location).toBe("/login?error=bad_state");
      expect(cookie).toBeNull();
    }
    expect(await accountsFor("1001")).toEqual([]);
  });

  it("rejects a callback when the signed-in user changed since the start", async () => {
    const [victim] = await db.insert(users).values({ name: "Victim" }).returning();
    const token = tokenFrom(await startSession(db, victim.id));
    mockX({ user: { id: "1009" } });
    const signedOut = await startFlow();
    expect((await callback(`code=a&state=${signedOut.state}`, { token })).location).toBe(
      "/login?error=bad_state",
    );
    const signedIn = await startFlow(undefined, token);
    expect((await callback(`code=a&state=${signedIn.state}`)).location).toBe(
      "/login?error=bad_state",
    );
    expect(await accountsFor("1009")).toEqual([]);
  });

  it("logs the failure's kind and status, never X profile data", async () => {
    const { state } = await startFlow();
    mockX({ me: { status: 403, body: { ...notEnrolled, data: { username: "private_name" } } } });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await callback(`code=a&state=${state}`);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private_name");
    expect(JSON.stringify(log.mock.calls)).toContain("client-not-enrolled");
  });

  it("refuses to link an X account that belongs to another user", async () => {
    const first = await startFlow();
    mockX({ user: { id: "1010" } });
    await callback(`code=a&state=${first.state}`);
    const [other] = await db.insert(users).values({}).returning();
    const token = tokenFrom(await startSession(db, other.id));
    const second = await startFlow(undefined, token);
    const { location } = await callback(`code=a&state=${second.state}`, { token });
    expect(location).toBe("/login?error=linked_elsewhere");
  });

  it.each<[string, Parameters<typeof mockX>[0]]>([
    ["/2/users/me answers 403 client-not-enrolled", { me: { status: 403, body: notEnrolled } }],
    ["/2/users/me answers 429", { me: { status: 429, body: { title: "Too Many Requests" } } }],
    [
      "/2/users/me answers 401 with a challenge",
      { me: { status: 401, body: {}, headers: { "WWW-Authenticate": 'Bearer error="x"' } } },
    ],
    [
      "the token endpoint answers 401",
      { token: { status: 401, body: { error: "unauthorized_client" } } },
    ],
    ["the token endpoint answers 403", { token: { status: 403, body: notEnrolled } }],
    ["the token endpoint answers 429", { token: { status: 429, body: {} } }],
  ])("shows x_api_refused when %s", async (_, mocks) => {
    const { state } = await startFlow();
    mockX({ user: { id: "1006" }, ...mocks });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { location, cookie } = await callback(`code=a&state=${state}`);
    expect(location).toBe("/login?error=x_api_refused");
    expect(cookie).toBeNull();
    expect(await accountsFor("1006")).toEqual([]);
  });

  it.each<[string, Parameters<typeof mockX>[0]]>([
    ["a failed code exchange", { token: { status: 400, body: { error: "invalid_grant" } } }],
    ["a profile without a username", { user: { id: "1000", username: undefined } }],
    ["a profile without an id", { user: { id: undefined } }],
    ["a non-numeric id", { user: { id: "12ab" } }],
    ["an over-long id", { user: { id: "1".repeat(21) } }],
    ["a username with other characters", { user: { username: "shara.dev" } }],
    ["an over-long username", { user: { username: "a".repeat(16) } }],
    ["a server error from /2/users/me", { me: { status: 500, body: {} } }],
  ])("reports %s as provider_failed", async (_, mocks) => {
    const { state } = await startFlow();
    mockX(mocks);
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
    mockX({ user: { id: "1008" } });
    await callback(`code=a&state=${used.state}`);
    expect((await callback(`code=a&state=${used.state}`)).location).toBe("/login?error=bad_state");
  });

  it("stores only an https avatar URL", async () => {
    const { state } = await startFlow();
    mockX({ user: { id: "2001", profile_image_url: "http://pbs.twimg.com/a_normal.jpg" } });
    await callback(`code=a&state=${state}`);
    const [account] = await accountsFor("2001");
    const [user] = await db.select().from(users).where(eq(users.id, account.userId));
    expect(user.avatarUrl).toBeNull();
  });

  it("does not accept a Google flow's state", async () => {
    const res = await fetchApp("/auth/google");
    const state = new URL(res.headers.get("Location") ?? "").searchParams.get("state");
    expect((await callback(`code=a&state=${state}`)).location).toBe("/login?error=bad_state");
  });
});

describe("/login with X", () => {
  it("enables X when configured and keeps redirectTo for the start route", async () => {
    const html = await (await fetchApp("/login?redirectTo=%2Fsettings")).text();
    expect(html).toContain('action="/auth/x"');
    expect(html).not.toContain("X sign-in isn&#x27;t set up yet.");
  });

  it("explains a refused X API request", async () => {
    const html = await (await fetchApp("/login?error=x_api_refused")).text();
    expect(html).toContain("X turned down our request for your profile");
  });

  it("treats X as unavailable without both credentials", () => {
    expect(xConfig({ X_CLIENT_ID: "", X_CLIENT_SECRET: "s" })).toBeNull();
    expect(xConfig({ X_CLIENT_ID: "id" })).toBeNull();
    expect(xConfig({ X_CLIENT_ID: "id", X_CLIENT_SECRET: "s" })).toEqual({
      clientId: "id",
      clientSecret: "s",
    });
  });
});
