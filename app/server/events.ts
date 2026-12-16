// Creator stats (SPEC §8a): one Analytics Engine data point per event, written while the Worker
// handles the request. Nothing that identifies the visitor is stored (no IP, user agent, email or
// cookie), and nothing they typed: source, platform and post id come from fixed lists and shapes.
import { env } from "cloudflare:workers";
import { isbot } from "isbot";

import { isPostId, type ParsedPost, type PostPlatform } from "~/lib/post-url";

import { logError } from "./log";

type Post = Pick<ParsedPost, "platform" | "postId">;

export type TrackedEvent =
  // Without a resource: the profile.
  | { event: "view"; resourceId?: string }
  | { event: "unlock" | "email_captured" | "download" | "prompt_copy"; resourceId: string }
  | { event: "gate_step_click"; resourceId: string; platform: PostPlatform }
  | { event: "match_success"; resourceId: string; post: Post }
  | { event: "match_fail"; post: Post };

// The share links' `?s=` values (SPEC §8a), and the platform each stands for.
const SOURCES = { x: "x", ig: "instagram", tt: "tiktok", yt: "youtube" } as const;
type Source = keyof typeof SOURCES;
const isSource = (value: string): value is Source => Object.hasOwn(SOURCES, value);

// Referrers that name a source, subdomains (l.instagram.com) included.
const REFERRER_HOSTS: [string, Source][] = [
  ["x.com", "x"],
  ["twitter.com", "x"],
  ["t.co", "x"],
  ["instagram.com", "ig"],
  ["tiktok.com", "tt"],
  ["youtube.com", "yt"],
  ["youtu.be", "yt"],
];

const refererOf = (request: Request) => URL.parse(request.headers.get("Referer") ?? "");

// What the URL says about where the visitor came from: `s`, and `p` = `<source>.<post id>` once a
// pasted post was matched. Anything else in them counts as absent.
function readQuery(request: Request): { source: Source | null; post: Post | null } {
  const { searchParams } = new URL(request.url);
  const s = searchParams.get("s") ?? "";
  const [code, postId, extra] = (searchParams.get("p") ?? "").split(".");
  const platform = isSource(code) ? SOURCES[code] : null;
  return {
    source: isSource(s) ? s : null,
    post:
      platform && postId && extra === undefined && isPostId(platform, postId)
        ? { platform, postId }
        : null,
  };
}

// The query ("" or "?s=...&p=...") that takes the source, and the matched post, to the visitor's
// next page, unlock or download: no cookie holds them (SPEC §8a). Built from the URL alone, so a
// cacheable page that contains it stays the same for everyone.
export function carriedQuery(request: Request, matched?: Post): string {
  const came = readQuery(request);
  const post = matched ?? came.post;
  const query = new URLSearchParams();
  if (came.source) query.set("s", came.source);
  const code = Object.keys(SOURCES).find((key) => isSource(key) && SOURCES[key] === post?.platform);
  if (post && code) query.set("p", `${code}.${post.postId}`);
  return query.size > 0 ? `?${query}` : "";
}

function sourceOf(request: Request): Source | "" {
  const { source } = readQuery(request);
  if (source) return source;
  const host = refererOf(request)?.hostname;
  const known = REFERRER_HOSTS.find(([name]) => host === name || host?.endsWith(`.${name}`));
  return known?.[1] ?? "";
}

// Never throws and never waits: without the binding, or when the write fails, the request goes on.
// Known bots and link-preview crawlers are not counted, nor are HEAD requests.
export function trackEvent(request: Request, tenantId: string, event: TrackedEvent) {
  const dataset: AnalyticsEngineDataset | undefined = env.EVENTS;
  if (!dataset || request.method === "HEAD" || isbot(request.headers.get("User-Agent"))) return;
  try {
    const post = "post" in event ? event.post : readQuery(request).post;
    const platform = "platform" in event ? event.platform : post?.platform;
    // A step on another platform than the post's: the id would read as that platform's.
    const postId = post?.platform === platform ? post?.postId : undefined;
    const country = request.cf?.country;
    dataset.writeDataPoint({
      indexes: [tenantId],
      blobs: [
        event.event,
        ("resourceId" in event && event.resourceId) || "",
        sourceOf(request),
        platform ?? "",
        postId ?? "",
        typeof country === "string" ? country : "",
      ],
      doubles: [1],
    });
  } catch (error) {
    logError("writing an event failed", error);
  }
}

// A view of the profile, or of `resource`. Loaders also run when the page loads its data again
// (after an unlock, a refused post or a theme change): the request then comes from that same page,
// or is the form post itself (only posts carry an Origin here), and is not another view.
export function trackView(
  request: Request,
  tenantId: string,
  resource?: { id: string; slug: string },
) {
  if (request.headers.has("Origin")) return;
  const referer = refererOf(request);
  const path = resource ? `/r/${resource.slug}` : "/";
  if (
    referer?.origin === new URL(request.url).origin &&
    (referer.pathname === path || referer.pathname === `${path}/`)
  ) {
    return;
  }
  trackEvent(request, tenantId, { event: "view", resourceId: resource?.id });
}
