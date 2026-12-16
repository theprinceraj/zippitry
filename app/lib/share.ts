// The sources a share link can name in `?s=` (SPEC §8a), as app/server/events.ts reads them.
export const SOURCE_LABELS = { x: "X", ig: "Instagram", tt: "TikTok", yt: "YouTube" };

// One link per source to a creator's public page (`pageUrl`, absolute).
export const shareLinks = (pageUrl: string) =>
  Object.entries(SOURCE_LABELS).map(([source, label]) => {
    const url = new URL(pageUrl);
    url.searchParams.set("s", source);
    return { source, label, url: url.toString() };
  });
