// What the page needs to load PostHog (SPEC §8a), from the root loader: only on app.<root> and the
// marketing site (postHogClient), so a creator page never loads it.
export type PostHogClient = {
  key: string;
  host: string;
  assets: string;
  distinctId: string | null;
  // Only the dashboard has sessions: signed out there means the person is gone.
  dashboard: boolean;
};

// The few calls we make on PostHog's own script (array.js), which sets `window.posthog`.
type PostHog = {
  init: (key: string, options: Record<string, unknown>) => void;
  identify: (id: string) => void;
  reset: () => void;
  get_distinct_id: () => string;
  get_property: (name: string) => unknown;
};
declare global {
  interface Window {
    posthog?: PostHog;
  }
}

let loading: Promise<PostHog | undefined> | null = null;

function load({ key, host, assets }: PostHogClient): Promise<PostHog | undefined> {
  loading ??= new Promise((resolve) => {
    const script = document.createElement("script");
    script.async = true;
    script.crossOrigin = "anonymous";
    script.src = `${assets}/static/array.js`;
    script.addEventListener("load", () => {
      window.posthog?.init(key, {
        api_host: host,
        // No person profiles for anonymous marketing visitors.
        person_profiles: "identified_only",
        capture_pageview: "history_change",
        // Session replay never records what a creator types.
        session_recording: { maskAllInputs: true },
        // Per host, never a cookie on .<root>: creator hosts stay cookieless (CLAUDE.md).
        persistence: "localStorage",
      });
      resolve(window.posthog);
    });
    // Blocked or offline: the page works the same without it.
    script.addEventListener("error", () => resolve(undefined));
    document.head.appendChild(script);
  });
  return loading;
}

// Loads PostHog and keeps its person on our `users.id`. Another signed-in user in the same
// browser starts a fresh person instead of merging into the last one. The root imports this module
// only when the page has a client, so creator pages never fetch it.
export async function startPostHog(client: PostHogClient) {
  const posthog = await load(client);
  const { distinctId, dashboard } = client;
  if (!posthog) return;
  const identified = posthog.get_property("$user_state") === "identified";
  if (!distinctId) {
    // Signed out: later activity here is not the last user's.
    if (dashboard && identified) posthog.reset();
    return;
  }
  if (posthog.get_distinct_id() === distinctId) return;
  if (identified) posthog.reset();
  posthog.identify(distinctId);
}
