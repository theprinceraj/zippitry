import { Link } from "react-router";

import { MarketingFrame } from "~/components/marketing-frame";
import { ARTICLES, articlePath, formatDay } from "~/lib/articles";
import { pageMeta } from "~/lib/marketing-meta";
import { marketingLoader } from "~/server/marketing";

import type { Route } from "./+types/blog";

export function loader(args: Route.LoaderArgs) {
  return marketingLoader(args);
}

export function meta({ loaderData }: Route.MetaArgs) {
  return pageMeta(
    {
      title: "Blog",
      description:
        "Guides for creators who give away prompts, guides and files: follow gates, emails, and getting people from a post to a resource.",
    },
    loaderData,
  );
}

export default function Blog({ loaderData }: Route.ComponentProps) {
  return (
    <MarketingFrame signInUrl={loaderData.signIn}>
      <div className="mx-auto max-w-2xl">
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Blog</h1>
        <p className="mt-4 text-lg text-muted">For creators who give things away.</p>
        <ul className="mt-10 divide-y divide-border border-y border-border">
          {ARTICLES.map((article) => (
            <li key={article.slug} className="py-6">
              <h2 className="text-2xl font-semibold tracking-tight">
                <Link
                  className="rounded-sm hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  to={articlePath(article.slug)}
                >
                  {article.title}
                </Link>
              </h2>
              <p className="mt-2">{article.description}</p>
              <p className="mt-2 text-sm text-muted">
                <time dateTime={article.published}>{formatDay(article.published)}</time>
              </p>
            </li>
          ))}
        </ul>
      </div>
    </MarketingFrame>
  );
}
