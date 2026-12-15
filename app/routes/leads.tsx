import { env } from "cloudflare:workers";
import { data, Form, Link } from "react-router";

import { Button } from "~/components/ui/button";
import { siteContext } from "~/lib/site";
import { loaderCacheControl } from "~/server/creator";
import { getDb } from "~/server/db/client";
import { DELETED_RESOURCES, listLeads } from "~/server/repo/leads";
import { listResources } from "~/server/repo/resources";
import { requireWorkspace } from "~/server/session";

import type { Route } from "./+types/leads";

const PAGE_SIZE = 50;

// app.<root> only (SPEC §8): the workspace's leads, newest first. `resource` filters and `before`
// (a lead id) pages; another workspace's ids match nothing.
export async function loader({ context, request }: Route.LoaderArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  const { scope } = requireWorkspace(context, request);
  const db = getDb(env.DB);
  const params = new URL(request.url).searchParams;
  const resource = params.get("resource") || undefined;
  const before = params.get("before") || undefined;
  const [resources, rows] = await Promise.all([
    listResources(scope, db),
    // One more than a page, to know whether an older page exists.
    listLeads(scope, db, { resource, before, limit: PAGE_SIZE + 1 }),
  ]);
  const page = rows.slice(0, PAGE_SIZE);
  const pageHref = (cursor?: string) => {
    const search = new URLSearchParams({
      ...(resource && { resource }),
      ...(cursor && { before: cursor }),
    }).toString();
    return search ? `/leads?${search}` : "/leads";
  };
  return data(
    {
      leads: page.map(({ id, email, title, resourceId, createdAt }) => ({
        id,
        email,
        title,
        deleted: resourceId === null,
        // A UTC date, so the server and the browser render the same text.
        date: createdAt.toISOString().slice(0, 10),
      })),
      resources: [
        ...resources.map(({ id, title }) => ({ value: id, label: title })),
        { value: DELETED_RESOURCES, label: "Deleted resources" },
        // An old link to a resource since deleted: say so, instead of showing "All resources".
        ...(resource && resource !== DELETED_RESOURCES && !resources.some((r) => r.id === resource)
          ? [{ value: resource, label: "Unknown resource" }]
          : []),
      ],
      resource: resource ?? "",
      newestHref: before ? pageHref() : null,
      olderHref: rows.length > PAGE_SIZE ? pageHref(page[page.length - 1].id) : null,
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export const headers = loaderCacheControl;

export function meta() {
  return [{ title: "Leads · Zippitry" }];
}

export default function Leads({ loaderData }: Route.ComponentProps) {
  const { leads, resources, resource, newestHref, olderHref } = loaderData;
  return (
    <main className="mx-auto max-w-2xl p-4 sm:p-8">
      <Link to="/" className="text-sm text-muted underline">
        Back to dashboard
      </Link>
      <header className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Leads</h1>
        {/* A plain link: the browser downloads it, the router must not fetch it. */}
        <a href="/leads/export" download className="font-medium underline">
          Export all as CSV
        </a>
      </header>
      <p className="mt-2 text-muted">
        Email addresses visitors gave to unlock your resources. Nobody checked that they are theirs.
      </p>
      <Form method="get" className="mt-6 flex flex-wrap items-end gap-3">
        <div className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor="resource" className="text-sm font-medium text-ink">
            Resource
          </label>
          <select
            // Remounts when the filter changes by navigation, so it shows the applied one.
            key={resource}
            id="resource"
            name="resource"
            defaultValue={resource}
            className="h-10 w-64 max-w-full rounded-md border border-border-strong bg-surface px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <option value="">All resources</option>
            {resources.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" variant="secondary">
          Filter
        </Button>
      </Form>
      {leads.length === 0 ? (
        <p className="mt-6 text-muted">
          {resource || newestHref
            ? "No leads here."
            : "No leads yet. Add an email gate to a resource to collect them."}
        </p>
      ) : (
        <ul className="mt-6 divide-y divide-border">
          {leads.map((lead) => (
            <li key={lead.id} className="flex items-start justify-between gap-4 py-3">
              <div className="min-w-0">
                <p className="font-medium break-all">{lead.email}</p>
                <p className="text-sm break-words text-muted">
                  {lead.title}
                  {lead.deleted && " (deleted)"}
                </p>
              </div>
              <time dateTime={lead.date} className="shrink-0 text-sm text-muted">
                {lead.date}
              </time>
            </li>
          ))}
        </ul>
      )}
      {(newestHref || olderHref) && (
        <nav aria-label="Pages" className="mt-6 flex justify-between gap-4">
          {newestHref ? (
            <Link className="font-medium underline" to={newestHref}>
              Newest
            </Link>
          ) : (
            <span />
          )}
          {olderHref && (
            <Link className="font-medium underline" to={olderHref}>
              Older
            </Link>
          )}
        </nav>
      )}
    </main>
  );
}
