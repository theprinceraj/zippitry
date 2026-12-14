// OAuth state for the sign-in redirects (SPEC §3): what the callback needs to finish a flow it
// did not start. Held in KV under the random `state` value for 10 minutes and deleted when read,
// so a callback URL works once. KV is eventually consistent, so single use is best effort across
// locations; PKCE and the nonce still bind the code to the browser that started the flow.
import * as oauth from "oauth4webapi";

import type { ProviderProfile } from "./repo/users";

export const OAUTH_STATE_TTL_SECONDS = 600;

export type OAuthState = {
  provider: ProviderProfile["provider"];
  codeVerifier: string;
  // OIDC only (Google); X has no ID token.
  nonce?: string;
  // A safe relative path (see safeRedirectPath).
  redirectTo: string;
};

const key = (state: string) => `oauth-state:${state}`;

// Stores the flow and returns the `state` value to send to the provider.
export async function saveOAuthState(kv: KVNamespace, flow: OAuthState): Promise<string> {
  const state = oauth.generateRandomState();
  await kv.put(key(state), JSON.stringify(flow), { expirationTtl: OAUTH_STATE_TTL_SECONDS });
  return state;
}

// The stored flow for `state`, deleted on read. Null when unknown, expired, used or for
// another provider.
export async function takeOAuthState(
  kv: KVNamespace,
  provider: OAuthState["provider"],
  state: string | null,
): Promise<OAuthState | null> {
  if (!state) return null;
  const flow = await kv.get<OAuthState>(key(state), "json");
  if (!flow) return null;
  await kv.delete(key(state));
  return flow.provider === provider ? flow : null;
}
