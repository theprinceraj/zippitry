import type { ReactNode } from "react";

import { MarketingFrame, SignUpPanel } from "~/components/marketing-frame";
import { type Article, AUTHOR, formatDay } from "~/lib/articles";

// Plain elements inside an article or comparison get their look here.
export const proseClass =
  "grid gap-4 text-lg leading-relaxed break-words [&_a]:underline [&_h2]:mt-8 [&_h2]:text-2xl [&_h2]:font-semibold [&_h2]:tracking-tight [&_ol]:grid [&_ol]:list-decimal [&_ol]:gap-2 [&_ol]:pl-6 [&_ul]:grid [&_ul]:list-disc [&_ul]:gap-2 [&_ul]:pl-6";

export function ArticlePage({
  article,
  signInUrl,
  children,
}: {
  article: Article;
  signInUrl: string;
  children: ReactNode;
}) {
  const day = article.updated ?? article.published;
  return (
    <MarketingFrame signInUrl={signInUrl}>
      <article className="mx-auto max-w-2xl">
        <h1 className="text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
          {article.title}
        </h1>
        <p className="mt-4 mb-10 text-muted">
          By {AUTHOR.name} (
          <a className="underline hover:text-ink" href={AUTHOR.linkedin} rel="author">
            LinkedIn
          </a>
          ,{" "}
          <a className="underline hover:text-ink" href={AUTHOR.x} rel="author">
            X
          </a>
          ) · {article.updated ? "Updated " : ""}
          <time dateTime={day}>{formatDay(day)}</time>
        </p>
        <div className={proseClass}>{children}</div>
        <SignUpPanel signInUrl={signInUrl} />
      </article>
    </MarketingFrame>
  );
}
