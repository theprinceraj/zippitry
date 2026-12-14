// Sign in with X (SPEC §3): OAuth 2.0 authorization code flow with PKCE, via oauth4webapi, then
// GET /2/users/me for the account's id and username. X gives no email.
import * as oauth from "oauth4webapi";

import type { SignInError } from "./google";
import { saveOAuthState, takeOAuthState } from "./oauth-state";
import type { ProviderProfile } from "./repo/users";

declare global {
  namespace Cloudflare {
    interface Env {
      // Workers secret (.dev.vars locally); not in wrangler.jsonc, so not generated.
      X_CLIENT_SECRET?: string;
    }
  }
}

// X publishes no OAuth metadata document; these are its documented endpoints.
export const X_ISSUER: oauth.AuthorizationServer = {
  issuer: "https://x.com",
  authorization_endpoint: "https://x.com/i/oauth2/authorize",
  token_endpoint: "https://api.x.com/2/oauth2/token",
};

export const X_USERS_ME =
  "https://api.x.com/2/users/me?user.fields=profile_image_url,name,username";

export type XConfig = { clientId: string; clientSecret: string };

// Null when either credential is missing: the login page then shows X as unavailable.
export function xConfig(env: { X_CLIENT_ID?: string; X_CLIENT_SECRET?: string }): XConfig | null {
  const clientId = env.X_CLIENT_ID ?? "";
  const clientSecret = env.X_CLIENT_SECRET ?? "";
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

// From the request's own origin, like Google's. Each origin must be a callback URL on the X app.
export const xRedirectUri = (requestUrl: string) => new URL("/auth/x/callback", requestUrl).href;

// Starts a flow: stores state and PKCE verifier, and returns the URL to send the browser to
// plus the Set-Cookie value that binds the flow to this browser.
export async function xAuthorizationUrl(
  kv: KVNamespace,
  config: XConfig,
  requestUrl: string,
  redirectTo: string,
  linkUserId: string | null,
): Promise<{ url: string; setCookie: string }> {
  const codeVerifier = oauth.generateRandomCodeVerifier();
  const { state, setCookie } = await saveOAuthState(kv, {
    provider: "x",
    codeVerifier,
    redirectTo,
    linkUserId,
  });
  const url = new URL(X_ISSUER.authorization_endpoint ?? "");
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: xRedirectUri(requestUrl),
    response_type: "code",
    scope: "users.read tweet.read",
    state,
    code_challenge: await oauth.calculatePKCECodeChallenge(codeVerifier),
    code_challenge_method: "S256",
  }).toString();
  return { url: url.href, setCookie };
}

// `x_api_refused`: X turned our app away (no API access on our plan, not enrolled, rate
// limited), not a problem with the creator's account.
export class XSignInError extends Error {
  constructor(
    readonly code: SignInError | "x_api_refused",
    cause?: unknown,
  ) {
    super(`X sign-in failed: ${code}`, { cause });
  }
}

// HTTP Basic as X documents it: base64 of the raw `client_id:client_secret`. oauth4webapi's
// ClientSecretBasic percent-encodes both first (RFC 6749 2.3.1), turning e.g. `-` into `%2D`,
// which X's examples do not do.
const basicAuth =
  (config: XConfig): oauth.ClientAuth =>
  (_as, _client, _body, headers) => {
    headers.set("authorization", `Basic ${btoa(`${config.clientId}:${config.clientSecret}`)}`);
  };

const X_ID = /^\d{1,20}$/;
const X_USERNAME = /^\w{1,15}$/;

const REFUSED_STATUSES = new Set([401, 403, 429]);

// The HTTP status behind an oauth4webapi token-endpoint error, if it carries one.
function errorStatus(error: unknown): number | null {
  if (error instanceof oauth.ResponseBodyError) return error.status;
  if (error instanceof oauth.WWWAuthenticateChallengeError) return error.status;
  if (error instanceof oauth.OperationProcessingError && error.cause instanceof Response) {
    return error.cause.status;
  }
  return null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const text = (value: unknown) => (typeof value === "string" && value ? value : null);

// Finishes a flow from the callback request: checks state (and that this browser and signed-in
// user started it), exchanges the code (with the PKCE
// verifier, client authenticated with HTTP Basic) and reads the account from /2/users/me.
// The access token is used once and not stored.
export async function completeXSignIn(
  kv: KVNamespace,
  config: XConfig,
  request: Request,
  currentUserId: string | null,
): Promise<{ profile: ProviderProfile; redirectTo: string; linkUserId: string | null }> {
  const url = new URL(request.url);
  const flow = await takeOAuthState(kv, "x", request, currentUserId);
  if (url.searchParams.get("error") === "access_denied") throw new XSignInError("cancelled");
  if (!flow) throw new XSignInError("bad_state");

  const client: oauth.Client = { client_id: config.clientId };
  let accessToken: string;
  try {
    const params = oauth.validateAuthResponse(
      X_ISSUER,
      client,
      url,
      url.searchParams.get("state") ?? "",
    );
    const response = await oauth.authorizationCodeGrantRequest(
      X_ISSUER,
      client,
      basicAuth(config),
      params,
      xRedirectUri(request.url),
      flow.codeVerifier,
    );
    accessToken = (await oauth.processAuthorizationCodeResponse(X_ISSUER, client, response))
      .access_token;
  } catch (error) {
    const status = errorStatus(error);
    const refused = status !== null && REFUSED_STATUSES.has(status);
    throw new XSignInError(refused ? "x_api_refused" : "provider_failed", error);
  }

  let body: unknown;
  let status: number;
  try {
    const response = await oauth.protectedResourceRequest(accessToken, "GET", new URL(X_USERS_ME));
    status = response.status;
    body = await response.json().catch(() => null);
  } catch (error) {
    // oauth4webapi throws on a 401 that carries a WWW-Authenticate challenge.
    const refused = error instanceof oauth.WWWAuthenticateChallengeError;
    throw new XSignInError(refused ? "x_api_refused" : "provider_failed", error);
  }
  // X's "client-not-enrolled" problem (app lacks API access) comes back as a 403.
  // The body's `reason` (a problem code, not personal data) goes in the message for the log.
  const reason = isRecord(body) && typeof body.reason === "string" ? ` (${body.reason})` : "";
  const meError = new Error(`/2/users/me answered ${status}${reason}`);
  if (REFUSED_STATUSES.has(status)) throw new XSignInError("x_api_refused", meError);

  const data = isRecord(body) && isRecord(body.data) ? body.data : {};
  const id = text(data.id);
  const username = text(data.username);
  // X ids are numeric strings and usernames 1-15 word characters; anything else is not X's.
  if (status !== 200 || !id || !X_ID.test(id) || !username || !X_USERNAME.test(username)) {
    throw new XSignInError("provider_failed", meError);
  }
  const avatarUrl = text(data.profile_image_url);
  return {
    profile: {
      provider: "x",
      providerUserId: id,
      username,
      name: text(data.name),
      avatarUrl: avatarUrl?.startsWith("https://") ? avatarUrl : null,
    },
    redirectTo: flow.redirectTo,
    linkUserId: flow.linkUserId,
  };
}
