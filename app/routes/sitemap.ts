import { ARTICLES, articlePath } from "~/lib/articles";
import { CHECKED_ON, comparePath, TOOLS } from "~/lib/comparisons";
import { marketingLoader, textFile } from "~/server/marketing";

import type { Route } from "./+types/sitemap";

export function loader(args: Route.LoaderArgs) {
  const { home } = marketingLoader(args);
  const pages: { path: string; day?: string }[] = [
    { path: "/" },
    { path: "/blog" },
    ...ARTICLES.map((a) => ({ path: articlePath(a.slug), day: a.updated ?? a.published })),
    { path: "/compare", day: CHECKED_ON },
    ...TOOLS.map((t) => ({ path: comparePath(t.slug), day: CHECKED_ON })),
    { path: "/privacy" },
    { path: "/terms" },
  ];
  // Our own paths: letters, digits, hyphens and slashes, so nothing needs escaping.
  const urls = pages.map(
    ({ path, day }) =>
      `  <url><loc>${new URL(path, home)}</loc>${day ? `<lastmod>${day}</lastmod>` : ""}</url>`,
  );
  return textFile(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`,
    "application/xml",
  );
}
