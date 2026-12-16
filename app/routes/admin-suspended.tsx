import { env } from "cloudflare:workers";
import { data, Form } from "react-router";

import { AdminPage, NoteField, Pager, PublicLink, selectClass } from "~/components/admin";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { creatorSiteUrl } from "~/lib/site";
import { adminAction } from "~/server/admin";
import { loaderCacheControl } from "~/server/creator";
import { getDb } from "~/server/db/client";
import { listSuspendedResources, listSuspendedTenants } from "~/server/repo/admin";
import { PLATFORM_SCOPE } from "~/server/repo/scope";
import { requireAdmin } from "~/server/session";

import type { Route } from "./+types/admin-suspended";

const PAGE_SIZE = 50;

// app.<root> only, for admins (SPEC §8): what is suspended now, reported or not, newest workspace
// or resource first, with a button to restore it. `before` (an id of the kind shown) pages.
export async function loader({ context, request }: Route.LoaderArgs) {
  requireAdmin(context);
  const db = getDb(env.DB);
  const params = new URL(request.url).searchParams;
  const kind = params.get("kind") === "resource" ? "resource" : "tenant";
  const before = params.get("before") || undefined;
  // One more than a page, to know whether an older page exists.
  const options = { before, limit: PAGE_SIZE + 1 };
  const rows =
    kind === "resource"
      ? (await listSuspendedResources(PLATFORM_SCOPE, db, options)).map(
          ({ id, handle, title, suspendedFrom }) => ({
            id,
            handle,
            detail: `${title} (was ${suspendedFrom ?? "draft"})`,
          }),
        )
      : (await listSuspendedTenants(PLATFORM_SCOPE, db, options)).map((row) => ({
          ...row,
          detail: null,
        }));
  const page = rows.slice(0, PAGE_SIZE);
  const pageHref = (cursor?: string) =>
    `/admin/suspended?${new URLSearchParams({ kind, ...(cursor && { before: cursor }) }).toString()}`;
  return data(
    {
      kind,
      items: page.map((item) => ({
        ...item,
        url: creatorSiteUrl(request.url, env.ROOT_DOMAIN, item.handle),
      })),
      newestHref: before ? pageHref() : null,
      olderHref: rows.length > PAGE_SIZE ? pageHref(page[page.length - 1].id) : null,
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export const action = ({ context, request }: Route.ActionArgs) => adminAction(context, request);

export const headers = loaderCacheControl;

export function meta() {
  return [{ title: "Suspended · Admin · Zippitry" }];
}

export default function Suspended({ loaderData, actionData }: Route.ComponentProps) {
  const { kind, items, newestHref, olderHref } = loaderData;
  return (
    <AdminPage title="Suspended" result={actionData}>
      <Form method="get" className="mt-6 flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="kind" className="text-sm font-medium text-ink">
            Show
          </label>
          {/* Remounts when the filter changes by navigation, so it shows the applied one. */}
          <select key={kind} id="kind" name="kind" defaultValue={kind} className={selectClass}>
            <option value="tenant">Workspaces</option>
            <option value="resource">Resources</option>
          </select>
        </div>
        <Button type="submit" variant="secondary">
          Filter
        </Button>
      </Form>
      {items.length === 0 ? (
        <p className="mt-4 text-muted">Nothing suspended here.</p>
      ) : (
        <ul className="mt-4 grid gap-4">
          {items.map((item) => (
            <li key={item.id}>
              <Card className="grid gap-3 p-4">
                <p className="text-sm break-words">
                  <PublicLink href={item.url}>{item.handle}</PublicLink>
                  {item.detail && ` / ${item.detail}`}
                </p>
                <Form method="post" className="grid justify-items-start gap-3">
                  <input type="hidden" name={kind} value={item.id} />
                  <NoteField />
                  <Button
                    type="submit"
                    size="sm"
                    variant="secondary"
                    name="intent"
                    value={`restore-${kind}`}
                  >
                    Restore
                  </Button>
                </Form>
              </Card>
            </li>
          ))}
        </ul>
      )}
      <Pager newestHref={newestHref} olderHref={olderHref} />
    </AdminPage>
  );
}
