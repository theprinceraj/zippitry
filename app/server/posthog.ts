// Our product analytics (SPEC §8a): PostHog, only for creators on app.<root> and the marketing
// site, never for visitors on <handle>.<root>. POSTHOG_KEY is the project's public key; empty turns
// PostHog off everywhere (no snippet, no capture). POSTHOG_HOST is its ingestion host.
import { env, waitUntil } from "cloudflare:workers";

import type { PostHogClient } from "~/lib/posthog";
import type { Site } from "~/lib/site";

import { logError } from "./log";

export type Milestone =
  | "signed_up"
  | "handle_claimed"
  | "cloudflare_connect_started"
  | "cloudflare_connect_succeeded"
  | "cloudflare_connect_failed"
  | "trial_quota_hit"
  | "resource_published"
  | "first_unlock_received";

type PostHogEnv = { POSTHOG_KEY?: string; POSTHOG_HOST?: string };

function postHogConfig(from: PostHogEnv = env) {
  const key = from.POSTHOG_KEY?.trim();
  const host = URL.parse(from.POSTHOG_HOST ?? "");
  if (!key || host?.protocol !== "https:") return null;
  return { key, host: host.origin };
}

// What the page needs to load PostHog, or null: on creator hosts always null (SPEC §8a, CLAUDE.md).
// `distinctId` is the signed-in user's `users.id`.
export function postHogClient(site: Site, distinctId: string | null): PostHogClient | null {
  if (site.kind === "creator") return null;
  const config = postHogConfig();
  if (!config) return null;
  // PostHog serves its script from the ingestion host's assets twin (us.i → us-assets.i).
  const assets = config.host.replace(/\.i\.posthog\.com$/, "-assets.i.posthog.com");
  return { ...config, assets, distinctId, dashboard: site.kind === "dashboard" };
}

// Whether milestones are sent at all: a once-only one (first_unlock_received) is not used up
// while PostHog is off.
export const postHogEnabled = () => postHogConfig() !== null;

// One milestone for `userId` (our `users.id`, PostHog's distinct id). Sent after the response
// with waitUntil; never throws, never delays the request, and a failure is only logged.
export function captureMilestone(
  userId: string,
  event: Milestone,
  properties: Record<string, string> = {},
) {
  const config = postHogConfig();
  if (!config) return;
  const body = JSON.stringify({
    api_key: config.key,
    event,
    distinct_id: userId,
    properties: { ...properties, $lib: "zippitry-server" },
  });
  const sent = fetch(`${config.host}/i/v0/e/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  })
    .then((response) => {
      if (!response.ok)
        logError("posthog: capture refused", undefined, { status: response.status });
    })
    .catch((error: unknown) => logError("posthog: capture failed", error));
  waitUntil(sent);
}
