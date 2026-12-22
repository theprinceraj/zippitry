import { Link } from "react-router";

import { proseClass } from "~/components/article-page";
import { CompareTable } from "~/components/compare-table";
import { MarketingFrame, SignUpPanel } from "~/components/marketing-frame";
import { formatDay } from "~/lib/articles";
import { CHECKED_ON, compareTitle, TOOLS } from "~/lib/comparisons";
import { breadcrumbJsonLd, pageMeta } from "~/lib/marketing-meta";
import { marketingLoader } from "~/server/marketing";

import type { Route } from "./+types/compare-tool";

export function loader(args: Route.LoaderArgs) {
  const marketing = marketingLoader(args);
  const tool = TOOLS.find((t) => t.slug === args.params.tool);
  if (!tool) throw new Response("Not Found", { status: 404 });
  return { ...marketing, tool };
}

export function meta({ loaderData }: Route.MetaArgs) {
  if (!loaderData) return pageMeta({ title: "", description: "" }, undefined);
  const { tool, home, canonical } = loaderData;
  const title = compareTitle(tool);
  return [
    ...pageMeta({ title, description: tool.answer }, loaderData),
    breadcrumbJsonLd([
      { name: "Home", url: home },
      { name: "Compare", url: new URL("/compare", home).toString() },
      { name: title, url: canonical },
    ]),
  ];
}

export default function CompareTool({ loaderData }: Route.ComponentProps) {
  const { tool, signIn, host } = loaderData;
  return (
    <MarketingFrame signInUrl={signIn}>
      <div className="mx-auto max-w-3xl">
        <h1 className="text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
          {compareTitle(tool)}
        </h1>
        <div className={`${proseClass} mt-6`}>
          <p>{tool.answer}</p>
          <p>
            {tool.about} Zippitry is a page for free resources such as prompts, guides and files.
          </p>
        </div>
        <div className="mt-10">
          <CompareTable tools={[tool]} host={host} label={`Zippitry and ${tool.name} compared`} />
        </div>
        <div className={`${proseClass} mt-4`}>
          <h2>When {tool.name} is the better choice</h2>
          <ul>
            {tool.betterWhen.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
          <h2>When Zippitry is the better choice</h2>
          <ul>
            {tool.zippitryWhen.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
          <p className="text-base text-muted">
            We make Zippitry. Facts about {tool.name} come from its own site, checked on{" "}
            {formatDay(CHECKED_ON)}, and may have changed since.{" "}
            <Link to="/compare">See all comparisons</Link>
          </p>
        </div>
        <SignUpPanel signInUrl={signIn} />
      </div>
    </MarketingFrame>
  );
}
