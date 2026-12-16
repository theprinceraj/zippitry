// Parses a social post URL into its platform and post ID (SPEC §7). Pure, so "paste the post
// link" matching reuses it: a link parsed here and one stored by a creator give the same key.
export type PostPlatform = "x" | "instagram" | "tiktok" | "youtube";
export type ParsedPost = { platform: PostPlatform; postId: string; url: string };

export const POST_URL_MAX = 2048;

// Ties a Turnstile token to the paste box: set by the widget, checked by the server.
export const POST_MATCH_ACTION = "post-match";

const HOSTS: Record<string, PostPlatform> = {
  "x.com": "x",
  "twitter.com": "x",
  "mobile.twitter.com": "x",
  "instagram.com": "instagram",
  "tiktok.com": "tiktok",
  "m.tiktok.com": "tiktok",
  "youtube.com": "youtube",
  "m.youtube.com": "youtube",
  "music.youtube.com": "youtube",
  "youtu.be": "youtube",
};

// No leading zeros: "007" and "7" must not become two keys for one post.
const NUMERIC_ID = /^[1-9]\d{0,24}$/;
const SHORTCODE = /^[\w-]{5,40}$/;
const VIDEO_ID = /^[\w-]{11}$/;
const POST_ID = { x: NUMERIC_ID, instagram: SHORTCODE, tiktok: NUMERIC_ID, youtube: VIDEO_ID };
// Whether `id` has the shape of the platform's post ids: the rule parsePostUrl applies.
export const isPostId = (platform: PostPlatform, id: string) => POST_ID[platform].test(id);
const HANDLE = /^[\w.]{1,40}$/;

// Segments of the path, ignoring one trailing slash.
const segmentsOf = (pathname: string) => pathname.replace(/^\/|\/$/g, "").split("/");

// The ID and canonical URL of a post path on `platform`, or null when it is not a post.
function postOf(platform: PostPlatform, host: string, url: URL) {
  const s = segmentsOf(url.pathname);
  if (platform === "x") {
    // /<user>/status/<id>, /i/status/<id> and /i/web/status/<id>
    const at = s[s.length - 2] === "status" ? s.length - 1 : -1;
    const user = s[0];
    const shape =
      (s.length === 3 && at === 2) ||
      (s.length === 4 && user === "i" && s[1] === "web" && at === 3);
    if (!shape || !NUMERIC_ID.test(s[at]) || !(user === "i" || HANDLE.test(user))) return null;
    return { postId: s[at], url: `https://x.com/${user}/status/${s[at]}` };
  }
  if (platform === "instagram") {
    // /p/<code>, /reel/<code> and /<user>/p|reel/<code>
    const [kind, code] = s.length === 2 ? s : s.length === 3 && HANDLE.test(s[0]) ? s.slice(1) : [];
    if ((kind !== "p" && kind !== "reel") || !SHORTCODE.test(code)) return null;
    return { postId: code, url: `https://www.instagram.com/${kind}/${code}/` };
  }
  if (platform === "tiktok") {
    // /@<user>/video/<id>
    if (s.length !== 3 || !/^@[\w.]{1,40}$/.test(s[0]) || s[1] !== "video") return null;
    if (!NUMERIC_ID.test(s[2])) return null;
    return { postId: s[2], url: `https://www.tiktok.com/${s[0]}/video/${s[2]}` };
  }
  // youtube: watch?v=<id>, /shorts/<id>, youtu.be/<id>
  let id: string | undefined;
  if (host === "youtu.be") id = s.length === 1 ? s[0] : undefined;
  else if (s.length === 1 && s[0] === "watch") id = url.searchParams.get("v") ?? undefined;
  else if (s.length === 2 && s[0] === "shorts") id = s[1];
  if (!id || !VIDEO_ID.test(id)) return null;
  return { postId: id, url: `https://www.youtube.com/watch?v=${id}` };
}

// Strict: https only, a known host (`www.` allowed), no userinfo, no port, nothing but a post
// path. Query and fragment are dropped (YouTube keeps `v`). The returned `url` is canonical.
export function parsePostUrl(input: string): ParsedPost | null {
  // The URL parser silently strips tabs and newlines, so a pasted line break would pass.
  if (/[\t\r\n]/.test(input)) return null;
  const raw = input.trim();
  if (raw.length === 0 || raw.length > POST_URL_MAX) return null;
  // Checked on the raw text: the URL parser would drop a default port and normalise `\`.
  const authority = /^https:\/\/([^/?#]*)/i.exec(raw)?.[1];
  if (authority === undefined || !/^[a-z0-9.-]+$/i.test(authority)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const platform = Object.hasOwn(HOSTS, host) ? HOSTS[host] : undefined;
  if (!platform || url.username || url.password || url.port) return null;
  const post = postOf(platform, host, url);
  return post && { platform, ...post };
}
