// OAuth state for sign-in and Connect Cloudflare (SPEC §3, §6.1): what the callback needs to
// finish a flow it did not start. Held in KV under the random `state` value for 10 minutes and
// deleted when read.
// The flow is bound to the browser that started it by the `__Host-oauth` cookie (which must equal
// `state`) and to whoever was signed in then (`linkUserId`), so a callback URL sent to someone
// else cannot sign them in to, or link, an attacker's account. KV is eventually consistent, so
// single use is best effort across locations.
import * as oauth from "oauth4webapi";

import type { ProviderProfile } from "./repo/users";
import { readCookie } from "./session";

export const OAUTH_STATE_TTL_SECONDS = 600;
export const OAUTH_COOKIE = "__Host-oauth";
// oauth4webapi's states are 43 characters; anything far longer is not ours.
const MAX_STATE_LENGTH = 128;

export type OAuthState = {
  provider: ProviderProfile["provider"] | "cloudflare";
  codeVerifier: string;
  // OIDC only (Google); X has no ID token.
  nonce?: string;
  // A safe relative path (see safeRedirectPath).
  redirectTo: string;
  // The user signed in when the flow started (the provider gets linked to them), or null.
  linkUserId: string | null;
  // Cloudflare only: the account the creator picked when an earlier grant covered several.
  accountId?: string;
};

const key = (state: string) => `oauth-state:${state}`;

// Sent with every callback response, whatever the outcome.
export const clearOAuthCookie = () =>
  `${OAUTH_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;

// Stores the flow. Returns the `state` value to send to the provider and the Set-Cookie value
// that binds it to this browser.
export async function saveOAuthState(kv: KVNamespace, flow: OAuthState) {
  const state = oauth.generateRandomState();
  await kv.put(key(state), JSON.stringify(flow), { expirationTtl: OAUTH_STATE_TTL_SECONDS });
  const setCookie = `${OAUTH_COOKIE}=${state}; Max-Age=${OAUTH_STATE_TTL_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`;
  return { state, setCookie };
}

// The stored flow for the callback `request`, deleted on read. Null when the state is missing,
// too long, unknown, expired or used, when it is not this browser's (`__Host-oauth` differs),
// when it is another provider's, or when the signed-in user changed since the flow started.
export async function takeOAuthState(
  kv: KVNamespace,
  provider: OAuthState["provider"],
  request: Request,
  currentUserId: string | null,
): Promise<OAuthState | null> {
  const state = new URL(request.url).searchParams.get("state");
  if (!state || state.length > MAX_STATE_LENGTH) return null;
  if (readCookie(request.headers.get("Cookie"), OAUTH_COOKIE) !== state) return null;
  const flow = await kv.get<OAuthState>(key(state), "json");
  if (!flow) return null;
  await kv.delete(key(state));
  if (flow.provider !== provider || flow.linkUserId !== currentUserId) return null;
  return flow;
}
