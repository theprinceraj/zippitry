import { Link } from "react-router";

import { proseClass } from "~/components/article-page";
import { CompareTable } from "~/components/compare-table";
import { MarketingFrame, SignUpPanel } from "~/components/marketing-frame";
import { formatDay } from "~/lib/articles";
import { CHECKED_ON, comparePath, compareTitle, TOOLS } from "~/lib/comparisons";
import { breadcrumbJsonLd, pageMeta } from "~/lib/marketing-meta";
import { marketingLoader } from "~/server/marketing";

import type { Route } from "./+types/compare";

const TITLE = "Zippitry compared with other creator tools";

export function loader(args: Route.LoaderArgs) {
  return marketingLoader(args);
}

export function meta({ loaderData }: Route.MetaArgs) {
  const tags = pageMeta(
    {
      title: TITLE,
      description:
        "Zippitry, Linktree, Beacons, Stan and Gumroad side by side: price, fees, free files, emails and what each can ask for before a resource opens.",
    },
    loaderData,
  );
  if (!loaderData) return tags;
  return [
    ...tags,
    breadcrumbJsonLd([
      { name: "Home", url: loaderData.home },
      { name: "Compare", url: loaderData.canonical },
    ]),
  ];
}

export default function Compare({ loaderData }: Route.ComponentProps) {
  return (
    <MarketingFrame signInUrl={loaderData.signIn}>
      <h1 className="max-w-3xl text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
        {TITLE}
      </h1>
      <div className={`${proseClass} mt-6 max-w-2xl`}>
        <p>
          Zippitry is for giving resources away and asking for a follow, a like or an email. If you
          want to sell, or need one page for all your links, another tool here will suit you better.
        </p>
        <ul>
          {TOOLS.map((tool) => (
            <li key={tool.slug}>
              <Link to={comparePath(tool.slug)}>{compareTitle(tool)}</Link> {tool.about}
            </li>
          ))}
        </ul>
        <p className="text-base text-muted">
          We make Zippitry. Facts about the other tools come from their own sites, checked on{" "}
          {formatDay(CHECKED_ON)}.
        </p>
      </div>
      <div className="mt-10">
        <CompareTable tools={TOOLS} host={loaderData.host} label="Comparison of all tools" />
      </div>
      <SignUpPanel signInUrl={loaderData.signIn} />
    </MarketingFrame>
  );
}
