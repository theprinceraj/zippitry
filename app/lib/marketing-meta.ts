import type { MetaDescriptor } from "react-router";

import { type Article, articlePath, AUTHOR } from "./articles";

// What marketingLoader (app/server/marketing.ts) gives every page of the marketing site.
export type MarketingData = { host: string; home: string; signIn: string; canonical: string };

export const SITE_DESCRIPTION =
  "Zippitry gives creators a page for free resources such as prompts, guides and files. Each resource can ask people to follow, like, subscribe or leave an email before it opens.";

const jsonLd = (value: Record<string, unknown>): MetaDescriptor => ({
  "script:ld+json": { "@context": "https://schema.org", ...value },
});

const organizationLd = (home: string) => ({
  "@type": "Organization",
  "@id": `${home}#organization`,
  name: "Zippitry",
  url: home,
  logo: new URL("/apple-touch-icon.png", home).toString(),
});

// Title, description, canonical and share tags of one marketing page. Without `marketing` the
// loader threw (another host), and the error page needs no tags.
export function pageMeta(
  page: { title: string; description: string; type?: "website" | "article" },
  marketing: MarketingData | undefined,
): MetaDescriptor[] {
  if (!marketing) return [{ title: "Zippitry" }];
  return [
    { title: `${page.title} · Zippitry` },
    { name: "description", content: page.description },
    { tagName: "link", rel: "canonical", href: marketing.canonical },
    { property: "og:type", content: page.type ?? "website" },
    { property: "og:site_name", content: "Zippitry" },
    { property: "og:title", content: page.title },
    { property: "og:description", content: page.description },
    { property: "og:url", content: marketing.canonical },
    { name: "twitter:card", content: "summary" },
  ];
}

export function articleMeta(
  article: Article,
  marketing: MarketingData | undefined,
): MetaDescriptor[] {
  const tags = pageMeta({ ...article, type: "article" }, marketing);
  if (!marketing) return tags;
  return [
    ...tags,
    jsonLd({
      "@type": "BlogPosting",
      headline: article.title,
      description: article.description,
      datePublished: article.published,
      dateModified: article.updated ?? article.published,
      url: new URL(articlePath(article.slug), marketing.home).toString(),
      author: { "@type": "Person", name: AUTHOR.name, sameAs: [AUTHOR.linkedin, AUTHOR.x] },
      publisher: organizationLd(marketing.home),
    }),
  ];
}

export const breadcrumbJsonLd = (trail: { name: string; url: string }[]): MetaDescriptor =>
  jsonLd({
    "@type": "BreadcrumbList",
    itemListElement: trail.map(({ name, url }, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name,
      item: url,
    })),
  });

export function homeJsonLd(home: string): MetaDescriptor {
  const publisher = { "@id": `${home}#organization` };
  return jsonLd({
    "@graph": [
      {
        ...organizationLd(home),
        founder: { "@type": "Person", name: AUTHOR.name, sameAs: [AUTHOR.linkedin, AUTHOR.x] },
      },
      { "@type": "WebSite", name: "Zippitry", url: home, publisher },
      {
        "@type": "SoftwareApplication",
        name: "Zippitry",
        url: home,
        description: SITE_DESCRIPTION,
        applicationCategory: "BusinessApplication",
        operatingSystem: "Web",
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
        publisher,
      },
    ],
  });
}
