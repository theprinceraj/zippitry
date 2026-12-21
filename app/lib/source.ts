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

export function sourceOfReferrer(referrer: string | null): Source | null {
  const host = URL.parse(referrer ?? "")?.hostname;
  if (!host) return null;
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
