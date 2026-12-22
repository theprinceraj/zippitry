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
