// The blog's articles, newest first. Each one's text is the route module
// app/content/blog/<slug>.tsx; app/routes.ts, /blog, /sitemap.xml and /llms.txt read this list.
export type Article = {
  slug: string;
  title: string;
  // One or two sentences: the search result, the share card and the list on /blog.
  description: string;
  // Days, as YYYY-MM-DD.
  published: string;
  updated?: string;
};

export const ARTICLES: Article[] = [
  {
    slug: "collect-emails-with-a-free-download",
    title: "How to collect emails with a free download",
    description:
      "To collect emails with a free download, offer one useful file, ask only for an email address, and say what you will send. Here is each step.",
    published: "2026-12-22",
  },
  {
    slug: "share-a-free-resource-from-a-post",
    title: "How to share a free resource from an Instagram or X post",
    description:
      "Give each resource its own page, then lead people there from the post: a link where the app allows it, your bio, or the post's own link.",
    published: "2026-12-22",
  },
  {
    slug: "comment-to-dm-or-a-resource-page",
    title: "Comment-to-DM or a resource page: which should you use?",
    description:
      "Comment-to-DM sends a link to people who comment a keyword. A resource page is always open. What each does well, and when to use both.",
    published: "2026-12-22",
  },
  {
    slug: "where-to-host-files-you-give-away",
    title: "Where to host files you give away",
    description:
      "A shared drive is fine for a few people. For a public giveaway, look at size limits, download costs and who owns the files. How to choose.",
    published: "2026-12-22",
  },
  {
    slug: "what-is-a-follow-gate",
    title: "What is a follow gate?",
    description:
      "A follow gate asks people to follow you before a free resource opens. How it works, when to use one, and how to set one up.",
    published: "2026-12-22",
  },
];

export const AUTHOR = {
  name: "Prince Raj",
  linkedin: "https://www.linkedin.com/in/theprinceraj/",
  x: "https://x.com/theprinceraj",
};

export const articlePath = (slug: string) => `/blog/${slug}`;

export function findArticle(slug: string): Article {
  const article = ARTICLES.find((a) => a.slug === slug);
  if (!article) throw new Error(`No article "${slug}" in ARTICLES`);
  return article;
}

// "22 December 2026", the same on the server and in every browser.
export function formatDay(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}
