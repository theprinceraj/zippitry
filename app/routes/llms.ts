import { ARTICLES, articlePath } from "~/lib/articles";
import { comparePath, compareTitle, TOOLS } from "~/lib/comparisons";
import { SITE_DESCRIPTION } from "~/lib/marketing-meta";
import { marketingLoader, textFile } from "~/server/marketing";

import type { Route } from "./+types/llms";

// https://llmstxt.org: what Zippitry is and where to read more, for AI assistants.
export function loader(args: Route.LoaderArgs) {
  const { home, host } = marketingLoader(args);
  const link = (title: string, path: string, about: string) =>
    `- [${title}](${new URL(path, home)}): ${about}`;
  return textFile(`# Zippitry

> ${SITE_DESCRIPTION}

- Price: free forever.
- Each creator gets a page at \`<name>.${host}\`. Visitors need no account.
- A resource can hold prompts with a copy button, guides, images, video links and files.
- A resource can ask for a follow or like on X or Instagram, a subscribe or like on YouTube, or an email address. Creators can export the emails as a CSV file.
- Visitors can paste the link of an X or Instagram post on the creator's page to reach the resource that goes with it.
- Files start in 50 MB of trial storage, then live in the creator's own Cloudflare R2 bucket.

## Pages

${link("Home", "/", "what Zippitry does and common questions")}
${link("Privacy", "/privacy", "what data is collected and why")}
${link("Terms", "/terms", "the terms of service")}

## Articles

${ARTICLES.map((a) => link(a.title, articlePath(a.slug), a.description)).join("\n")}

## Comparisons

${link("All tools", "/compare", "Zippitry and other creator tools side by side")}
${TOOLS.map((t) => link(compareTitle(t), comparePath(t.slug), t.answer)).join("\n")}
`);
}
