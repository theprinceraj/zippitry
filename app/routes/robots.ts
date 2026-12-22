import { marketingLoader, textFile } from "~/server/marketing";

import type { Route } from "./+types/robots";

export function loader(args: Route.LoaderArgs) {
  const { home } = marketingLoader(args);
  return textFile(`User-agent: *\nAllow: /\n\nSitemap: ${home}sitemap.xml\n`);
}
