import { env } from "cloudflare:workers";
import type { ReactNode } from "react";
import { data, Link } from "react-router";

import { DashboardFrame } from "~/components/dashboard-frame";
import { PLATFORM_LABELS } from "~/components/post-links-panel";
import { ShareLinks } from "~/components/share-links";
import { PageHeader } from "~/components/ui/page-header";
import { SOURCE_LABELS } from "~/lib/share";
import { creatorSiteUrl, siteContext } from "~/lib/site";
import { loaderCacheControl } from "~/server/creator";
import { getDb } from "~/server/db/client";
import { countLeads } from "~/server/repo/leads";
import { findPostUrls } from "~/server/repo/resource-posts";
import { listResources } from "~/server/repo/resources";
import { requireWorkspace } from "~/server/session";
import { EVENT_DAYS, readStats } from "~/server/stats";

import type { Route } from "./+types/stats";

const RANGES = [7, 30, 90, 365];
const DEFAULT_DAYS = 30;

// A UTC date, so the server and the browser render the same text.
const day = (date: Date) => date.toISOString().slice(0, 10);

// app.<root> only (SPEC §8a): the workspace's numbers over the last `days` UTC days, today included.
export async function loader({ context, request }: Route.LoaderArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  const { tenant, scope } = requireWorkspace(context, request);
  const db = getDb(env.DB);
  const asked = new URL(request.url).searchParams.get("days");
  const days = RANGES.find((range) => String(range) === asked) ?? DEFAULT_DAYS;
  const now = new Date();
  const since = new Date(now);
  since.setUTCHours(0, 0, 0, 0);
  since.setUTCDate(since.getUTCDate() - (days - 1));

  const [stats, emails, resources] = await Promise.all([
    readStats(scope, since, db),
    countLeads(scope, db, since),
    listResources(scope, db),
  ]);
  const posts = stats.posts?.map((p) => ({
    platform: p.platform,
    postId: p.post_id,
    unlocks: p.unlocks,
  }));
  const linked = await findPostUrls(scope, db, posts ?? []);
  // Every source has a row, in the same order each time; the last one is for unknown ones.
  const sources = [...Object.entries(SOURCE_LABELS), ["", "Other or unknown"]];
  return data(
    {
      days,
      // Set when older days come from the nightly totals: the days the events themselves cover.
      recentDays: days > EVENT_DAYS ? EVENT_DAYS : null,
      from: day(since),
      to: day(now),
      emails,
      totals: stats.totals,
      resources:
        stats.resources?.map(({ resource_id, ...counts }) => ({
          ...counts,
          id: resource_id,
          // Null once deleted.
          title: resources.find((r) => r.id === resource_id)?.title ?? null,
        })) ?? null,
      posts:
        posts?.map((post) => ({
          ...post,
          url:
            linked.find((l) => l.platform === post.platform && l.postId === post.postId)?.url ??
            null,
        })) ?? null,
      sources:
        stats.sources &&
        sources.map(([source, label]) => {
          const row = stats.sources?.find((s) => s.source === source);
          return {
            label,
            profileViews: row?.profile_views ?? 0,
            resourceViews: row?.resource_views ?? 0,
            unlocks: row?.unlocks ?? 0,
          };
        }),
      // A suspended workspace has no page to share.
      pageUrl:
        tenant.status === "active"
          ? creatorSiteUrl(request.url, env.ROOT_DOMAIN, tenant.handle)
          : null,
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export const headers = loaderCacheControl;

export function meta() {
  return [{ title: "Stats · Zippitry" }];
}

// A fixed locale, so the server and the browser render the same text.
const number = new Intl.NumberFormat("en");

function Section({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <section className="mt-12">
      <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
      <p className="mt-1 max-w-prose text-sm text-muted">{hint}</p>
      {children}
    </section>
  );
}

const Note = ({ children }: { children: ReactNode }) => (
  <p className="mt-4 rounded-xl bg-subtle p-6 text-muted">{children}</p>
);
const NOT_AVAILABLE = <Note>Not available right now. Try again later.</Note>;

// Counts per row; the first column names the row and takes the space the numbers leave.
function CountTable({
  label,
  columns,
  rows,
}: {
  label: string;
  columns: string[];
  rows: { key: string; name: ReactNode; counts: number[] }[];
}) {
  return (
    <table className="mt-4 w-full table-fixed text-sm">
      <thead>
        <tr className="border-b border-border text-muted">
          <th scope="col" className="py-2 text-left font-medium">
            {label}
          </th>
          {columns.map((column) => (
            <th
              key={column}
              scope="col"
              className="w-18 py-2 pl-2 text-right align-bottom text-xs font-medium sm:w-28 sm:text-sm"
            >
              {column}
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="divide-y divide-border">
        {rows.map(({ key, name, counts }) => (
          <tr key={key}>
            <th scope="row" className="py-2 text-left font-normal break-words">
              {name}
            </th>
            {counts.map((value, i) => (
              <td key={columns[i]} className="py-2 pl-2 text-right align-top tabular-nums">
                {number.format(value)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// The funnel's steps as bars on one scale. The numbers are text; the bars only repeat them. The last
// step, the unlock, is green.
function Funnel({ steps }: { steps: [label: string, value: number][] }) {
  const max = Math.max(...steps.map(([, value]) => value), 1);
  return (
    <dl className="mt-4 grid gap-4">
      {steps.map(([label, value], i) => (
        // The bar is inside the dd, as a group in a dl holds only dt and dd; it is placed under both.
        <div key={label} className="relative flex items-baseline justify-between gap-3 pb-4.5">
          <dt className="text-sm">{label}</dt>
          <dd className="font-semibold tabular-nums">
            {number.format(value)}
            <span
              aria-hidden
              className={`absolute bottom-0 left-0 h-3 rounded-r-sm ${i === steps.length - 1 ? "bg-success" : "bg-border-strong"}`}
              style={{ width: `${(value / max) * 100}%` }}
            />
          </dd>
        </div>
      ))}
    </dl>
  );
}

export default function Stats({ loaderData }: Route.ComponentProps) {
  const { days, recentDays, from, to, emails, totals, resources, posts, sources, pageUrl } =
    loaderData;
  const available = totals || resources || posts || sources;
  const tiles: [string, number | undefined][] = [
    ["Profile views", totals?.profile_views],
    ["Downloads", totals?.downloads],
    ["Prompt copies", totals?.prompt_copies],
    ["Emails collected", emails],
  ];
  return (
    <DashboardFrame current="stats">
      <PageHeader title="Stats" />
      <nav aria-label="Date range" className="mt-6 flex flex-wrap gap-1">
        {RANGES.map((range) => (
          <Link
            key={range}
            to={`/stats?days=${range}`}
            aria-current={range === days ? "page" : undefined}
            className="rounded-md px-3 py-2 text-sm font-medium text-muted hover:bg-subtle hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-[current=page]:bg-tint aria-[current=page]:text-tint-ink"
          >
            Last {range} days
          </Link>
        ))}
      </nav>
      <p className="mt-3 max-w-prose text-sm text-muted">
        {from} to {to}, in UTC. These count actions, not people, and large numbers are estimates.
        {recentDays &&
          ` Days more than ${recentDays} days ago come from totals saved each night, so they are there only from when that started.`}
      </p>
      {!available && (
        <p role="status" className="mt-6">
          Stats are not available right now.
        </p>
      )}
      {/* One strip: each number draws its left and top line, and the strip clips the outer ones. */}
      <dl className="mt-6 grid grid-cols-2 overflow-hidden border-y border-border sm:grid-cols-4">
        {tiles.map(
          ([label, value]) =>
            (available || value !== undefined) && (
              <div key={label} className="-mt-px -ml-px border-t border-l border-border px-4 py-4">
                <dt className="text-sm text-muted">{label}</dt>
                <dd className="mt-1 text-2xl font-semibold tracking-tight tabular-nums">
                  {value === undefined ? "Not available" : number.format(value)}
                </dd>
              </div>
            ),
        )}
      </dl>
      {available && (
        <>
          <Section
            title="From view to unlock"
            hint="All resources together. A visitor can click several steps, so gate clicks can be higher than views. Email steps are not clicks, and resources without gates have views but no unlocks."
          >
            {totals ? (
              <Funnel
                steps={[
                  ["Resource views", totals.resource_views],
                  ["Follow and like clicks", totals.gate_clicks],
                  ["Unlocks", totals.unlocks],
                ]}
              />
            ) : (
              NOT_AVAILABLE
            )}
          </Section>
          <Section title="Top resources" hint="Up to 10, most unlocked first, then most viewed.">
            {!resources ? (
              NOT_AVAILABLE
            ) : resources.length === 0 ? (
              <Note>Nothing in these days yet.</Note>
            ) : (
              <CountTable
                label="Resource"
                columns={["Views", "Unlocks", "Downloads"]}
                rows={resources.map(({ id, title, views, unlocks, downloads }) => ({
                  key: id,
                  name:
                    title === null ? (
                      <span className="text-muted">Deleted resource</span>
                    ) : (
                      <Link
                        to={`/resources/${id}`}
                        className="underline underline-offset-4 hover:text-muted"
                      >
                        {title}
                      </Link>
                    ),
                  counts: [views, unlocks, downloads],
                }))}
              />
            )}
          </Section>
          <Section
            title="Top posts"
            hint={`Up to 10 posts whose link visitors pasted on your page before they unlocked something${recentDays ? `, in the last ${recentDays} days: older days are kept without posts` : ""}.`}
          >
            {!posts ? (
              NOT_AVAILABLE
            ) : posts.length === 0 ? (
              <Note>No unlocks from a pasted post link in these days.</Note>
            ) : (
              <CountTable
                label="Post"
                columns={["Unlocks"]}
                rows={posts.map(({ platform, postId, url, unlocks }) => ({
                  key: `${platform}.${postId}`,
                  name: (
                    <>
                      <span className="font-medium">{PLATFORM_LABELS[platform]}</span>{" "}
                      {url ? (
                        <a
                          href={url}
                          target="_blank"
                          rel="noreferrer"
                          className="break-all text-muted underline"
                        >
                          {url}
                        </a>
                      ) : (
                        <span className="break-all text-muted">{`post ${postId} (not linked to a resource now)`}</span>
                      )}
                    </>
                  ),
                  counts: [unlocks],
                }))}
              />
            )}
          </Section>
          <Section
            title="Where visitors came from"
            hint="From your share links, or the site that sent the visitor when their app says so. Some in-app browsers hide that site; their visitors count under Other or unknown, so share links count best."
          >
            {sources ? (
              <CountTable
                label="Source"
                columns={["Profile views", "Resource views", "Unlocks"]}
                rows={sources.map(({ label, profileViews, resourceViews, unlocks }) => ({
                  key: label,
                  name: label,
                  counts: [profileViews, resourceViews, unlocks],
                }))}
              />
            ) : (
              NOT_AVAILABLE
            )}
          </Section>
        </>
      )}
      {pageUrl && (
        <div className="mt-12 border-t border-border pt-8">
          <ShareLinks
            pageUrl={pageUrl}
            hint="Links to your profile. Use the matching one on each platform, so your stats show where visitors came from. A published resource has its own links on its page in the dashboard."
          />
        </div>
      )}
    </DashboardFrame>
  );
}
