// Sign in with Google (SPEC §3): OpenID Connect authorization code flow with PKCE, via oauth4webapi.
import * as oauth from "oauth4webapi";

import { saveOAuthState, takeOAuthState } from "./oauth-state";
import type { ProviderProfile } from "./repo/users";

declare global {
  namespace Cloudflare {
    interface Env {
      // Workers secret (.dev.vars locally); not in wrangler.jsonc, so not generated.
      GOOGLE_CLIENT_SECRET?: string;
    }
  }
}

// Google's published metadata (https://accounts.google.com/.well-known/openid-configuration),
// fixed here so sign-in does not depend on a discovery request.
export const GOOGLE_ISSUER: oauth.AuthorizationServer = {
  issuer: "https://accounts.google.com",
  authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  token_endpoint: "https://oauth2.googleapis.com/token",
  jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
  id_token_signing_alg_values_supported: ["RS256"],
};

export type GoogleConfig = { clientId: string; clientSecret: string };

// Null when either credential is missing: the login page then shows Google as unavailable.
export function googleConfig(env: {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
}): GoogleConfig | null {
  const clientId = env.GOOGLE_CLIENT_ID ?? "";
  const clientSecret = env.GOOGLE_CLIENT_SECRET ?? "";
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

// From the request's own origin (https://app.<root>/...), so no environment hard-codes a domain.
// Each origin must be listed as an authorized redirect URI on the Google OAuth client.
export const googleRedirectUri = (requestUrl: string) =>
  new URL("/auth/google/callback", requestUrl).href;

// Starts a flow: stores state, PKCE verifier and nonce, and returns the URL to send the browser
// to plus the Set-Cookie value that binds the flow to this browser.
export async function googleAuthorizationUrl(
  kv: KVNamespace,
  config: GoogleConfig,
  requestUrl: string,
  redirectTo: string,
  linkUserId: string | null,
): Promise<{ url: string; setCookie: string }> {
  const codeVerifier = oauth.generateRandomCodeVerifier();
  const nonce = oauth.generateRandomNonce();
  const { state, setCookie } = await saveOAuthState(kv, {
    provider: "google",
    codeVerifier,
    nonce,
    redirectTo,
    linkUserId,
  });
  const url = new URL(GOOGLE_ISSUER.authorization_endpoint ?? "");
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: googleRedirectUri(requestUrl),
    response_type: "code",
    scope: "openid email profile",
    state,
    nonce,
    code_challenge: await oauth.calculatePKCECodeChallenge(codeVerifier),
    code_challenge_method: "S256",
    prompt: "select_account",
  }).toString();
  return { url: url.href, setCookie };
}

// Why a callback failed, shown on /login as `?error=<code>`.
export type SignInError = "cancelled" | "bad_state" | "provider_failed";

export class GoogleSignInError extends Error {
  constructor(
    readonly code: SignInError,
    cause?: unknown,
  ) {
    super(`Google sign-in failed: ${code}`, { cause });
  }
}

const text = (value: unknown) => (typeof value === "string" && value ? value : null);

// Finishes a flow from the callback request: checks state (and that this browser and signed-in
// user started it), exchanges the code (with the PKCE
// verifier) and validates the ID token's issuer, audience, expiry and nonce. The ID token comes
// straight from Google's token endpoint over TLS, so its signature is not checked separately
// (OIDC Core 3.1.3.7).
export async function completeGoogleSignIn(
  kv: KVNamespace,
  config: GoogleConfig,
  request: Request,
  currentUserId: string | null,
): Promise<{ profile: ProviderProfile; redirectTo: string; linkUserId: string | null }> {
  const url = new URL(request.url);
  const flow = await takeOAuthState(kv, "google", request, currentUserId);
  if (url.searchParams.get("error") === "access_denied") throw new GoogleSignInError("cancelled");
  if (!flow?.nonce) throw new GoogleSignInError("bad_state");

  const client: oauth.Client = { client_id: config.clientId };
  try {
    const params = oauth.validateAuthResponse(
      GOOGLE_ISSUER,
      client,
      url,
      url.searchParams.get("state") ?? "",
    );
    const response = await oauth.authorizationCodeGrantRequest(
      GOOGLE_ISSUER,
      client,
      oauth.ClientSecretPost(config.clientSecret),
      params,
      googleRedirectUri(request.url),
      flow.codeVerifier,
    );
    const tokens = await oauth.processAuthorizationCodeResponse(GOOGLE_ISSUER, client, response, {
      expectedNonce: flow.nonce,
      requireIdToken: true,
    });
    const claims = oauth.getValidatedIdTokenClaims(tokens);
    if (!claims) throw new Error("no ID token");
    return {
      profile: {
        provider: "google",
        providerUserId: claims.sub,
        // An unverified address could belong to someone else.
        email: claims.email_verified === true ? text(claims.email) : null,
        name: text(claims.name),
        avatarUrl: text(claims.picture),
      },
      redirectTo: flow.redirectTo,
      linkUserId: flow.linkUserId,
    };
  } catch (error) {
    throw new GoogleSignInError("provider_failed", error);
  }
}
