// Where a visitor came from (SPEC §8a), shared by the server's events and the page's own fix-up of
// its URL. The share links' `?s=` values, and the platform each stands for.
export const SOURCES = { x: "x", ig: "instagram", tt: "tiktok", yt: "youtube" } as const;
export type Source = keyof typeof SOURCES;
export const isSource = (value: string): value is Source => Object.hasOwn(SOURCES, value);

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

// `new URL`, not URL.parse: this also runs in older in-app browsers.
export function sourceOfReferrer(referrer: string | null): Source | null {
  if (!referrer) return null;
  let host: string;
  try {
    host = new URL(referrer).hostname;
  } catch {
    return null;
  }
  return REFERRER_HOSTS.find(([name]) => host === name || host.endsWith(`.${name}`))?.[1] ?? null;
}

// The search to replace `search` with so the referrer's source travels on in the URL like a share
// link's, or null when the URL already names a source or the referrer names none.
export function searchWithReferrerSource(search: string, referrer: string): string | null {
  const params = new URLSearchParams(search);
  if (isSource(params.get("s") ?? "")) return null;
  const source = sourceOfReferrer(referrer);
  if (!source) return null;
  params.set("s", source);
  return `?${params}`;
}

// The carried query (`carriedQuery` on the server) with the page URL's `s` added when the server
// could not know it: the page added it after the HTML was made (useReferrerSource).
export function withSearchSource(query: string, search: string): string {
  const s = new URLSearchParams(search).get("s") ?? "";
  const params = new URLSearchParams(query);
  if (isSource(params.get("s") ?? "") || !isSource(s)) return query;
  const next = new URLSearchParams({ s });
  for (const [key, value] of params) if (key !== "s") next.append(key, value);
  return `?${next}`;
}

// True when `next` is `current` with only a known `s` added: what useReferrerSource does.
export function onlyAddsSource(current: URL, next: URL): boolean {
  if (current.pathname !== next.pathname) return false;
  const before = new URLSearchParams(current.search);
  const after = new URLSearchParams(next.search);
  if (isSource(before.get("s") ?? "") || !isSource(after.get("s") ?? "")) return false;
  before.delete("s");
  after.delete("s");
  return before.toString() === after.toString();
}
