import { env } from "cloudflare:workers";
import { data, Form } from "react-router";

import { AdminPage, NoteField, Pager, PublicLink, selectClass } from "~/components/admin";
import { SignOutAll } from "~/components/sign-out-all";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { Pill } from "~/components/ui/pill";
import { REPORT_REASON_LABELS } from "~/lib/report";
import { creatorSiteUrl } from "~/lib/site";
import { adminAction, unlocksToday } from "~/server/admin";
import { loaderCacheControl } from "~/server/creator";
import { getDb } from "~/server/db/client";
import {
  type AuditAction,
  type AuditTarget,
  REPORT_STATUSES,
  type ReportStatus,
} from "~/server/db/schema";
import { listAudit, listReports, platformCounts } from "~/server/repo/admin";
import { PLATFORM_SCOPE } from "~/server/repo/scope";
import { requireAdmin } from "~/server/session";

import type { Route } from "./+types/admin";

const PAGE_SIZE = 50;
const AUDIT_ROWS = 20;

// UTC text, so the server and the browser render the same.
const minute = (date: Date) => `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;

// app.<root> only, for admins (SPEC §8): reports of one status, newest first (`before`, a report
// id, pages), the platform's counts and the latest admin actions.
export async function loader({ context, request }: Route.LoaderArgs) {
  requireAdmin(context);
  const db = getDb(env.DB);
  const params = new URL(request.url).searchParams;
  const status = REPORT_STATUSES.find((s) => s === params.get("status")) ?? "open";
  const before = params.get("before") || undefined;
  const [rows, counts, unlocks, audit] = await Promise.all([
    // One more than a page, to know whether an older page exists.
    listReports(PLATFORM_SCOPE, db, { status, before, limit: PAGE_SIZE + 1 }),
    platformCounts(PLATFORM_SCOPE, db),
    unlocksToday(),
    listAudit(PLATFORM_SCOPE, db, AUDIT_ROWS),
  ]);
  const page = rows.slice(0, PAGE_SIZE);
  const pageHref = (cursor?: string) =>
    `/admin?${new URLSearchParams({ status, ...(cursor && { before: cursor }) }).toString()}`;
  return data(
    {
      status,
      counts: { ...counts, unlocks },
      reports: page.map(({ createdAt, slug, ...report }) => {
        const pageUrl = creatorSiteUrl(request.url, env.ROOT_DOMAIN, report.handle);
        return {
          ...report,
          pageUrl,
          resourceUrl: slug === null ? null : new URL(`/r/${slug}`, pageUrl).toString(),
          time: minute(createdAt),
        };
      }),
      audit: audit.map(({ createdAt, ...entry }) => ({ ...entry, time: minute(createdAt) })),
      newestHref: before ? pageHref() : null,
      olderHref: rows.length > PAGE_SIZE ? pageHref(page[page.length - 1].id) : null,
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export const action = ({ context, request }: Route.ActionArgs) => adminAction(context, request);

export const headers = loaderCacheControl;

export function meta() {
  return [{ title: "Admin · Zippitry" }];
}

const STATUS_LABELS: Record<ReportStatus, string> = {
  open: "Open",
  actioned: "Actioned",
  dismissed: "Dismissed",
};
const ACTION_LABELS: Record<AuditAction, string> = {
  suspend: "suspended",
  restore: "restored",
  dismiss: "dismissed",
  mark_actioned: "marked as actioned",
};
const TARGET_LABELS: Record<AuditTarget, string> = {
  tenant: "workspace",
  resource: "resource",
  report: "a report on",
};

type Report = Route.ComponentProps["loaderData"]["reports"][number];

function ReportItem({ report }: { report: Report }) {
  const { tenantStatus, resourceStatus, resourceId, resourceUrl, deletedTitle } = report;
  const suspended = tenantStatus === "suspended" || resourceStatus === "suspended";
  return (
    <li>
      <Card className="grid gap-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-medium">{REPORT_REASON_LABELS[report.reason]}</p>
          <p className="text-sm text-muted">{report.time}</p>
        </div>
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <PublicLink href={report.pageUrl}>{report.handle}</PublicLink>
          {tenantStatus !== "active" && <Pill tone="danger">{tenantStatus}</Pill>}
          <span aria-hidden>/</span>
          {resourceUrl ? (
            <PublicLink href={resourceUrl}>{report.title}</PublicLink>
          ) : (
            <span className="break-words">
              {deletedTitle === null ? "Whole page" : `${deletedTitle} (deleted)`}
            </span>
          )}
          {resourceStatus && (
            <Pill tone={resourceStatus === "suspended" ? "danger" : "neutral"}>
              {resourceStatus}
            </Pill>
          )}
        </p>
        {/* A stranger's text: shown as plain text, and its links are not links. */}
        {report.details && (
          <p
            dir="auto"
            className="rounded-md bg-subtle p-3 text-sm break-words whitespace-pre-wrap"
          >
            {report.details}
          </p>
        )}
        <Form method="post" className="grid gap-3">
          <input type="hidden" name="report" value={report.id} />
          <input type="hidden" name="tenant" value={report.tenantId} />
          {resourceId && <input type="hidden" name="resource" value={resourceId} />}
          <NoteField />
          <div className="flex flex-wrap gap-2">
            {resourceStatus && (
              <Button
                type="submit"
                size="sm"
                variant="secondary"
                name="intent"
                value={resourceStatus === "suspended" ? "restore-resource" : "suspend-resource"}
              >
                {resourceStatus === "suspended" ? "Restore resource" : "Suspend resource"}
              </Button>
            )}
            {tenantStatus !== "deleted" && (
              <Button
                type="submit"
                size="sm"
                variant="secondary"
                name="intent"
                value={tenantStatus === "suspended" ? "restore-tenant" : "suspend-tenant"}
              >
                {tenantStatus === "suspended" ? "Restore workspace" : "Suspend workspace"}
              </Button>
            )}
            {/* Suspended through another report: this one can still be closed as acted on. */}
            {report.status === "open" && suspended && (
              <Button
                type="submit"
                size="sm"
                variant="secondary"
                name="intent"
                value="mark-actioned"
              >
                Mark as actioned
              </Button>
            )}
            {report.status === "open" && (
              <Button type="submit" size="sm" variant="ghost" name="intent" value="dismiss">
                Dismiss
              </Button>
            )}
          </div>
        </Form>
      </Card>
    </li>
  );
}

export default function Admin({ loaderData, actionData }: Route.ComponentProps) {
  const { status, counts, reports, audit, newestHref, olderHref } = loaderData;
  const stats = [
    ["Workspaces", counts.workspaces],
    ["Resources", counts.resources],
    ["Unlocks today (UTC)", counts.unlocks ?? "Not available"],
  ];
  return (
    <AdminPage title="Admin" result={actionData}>
      <dl className="mt-6 grid gap-3 sm:grid-cols-3">
        {stats.map(([label, value]) => (
          <Card key={label} className="p-4">
            <dt className="text-sm text-muted">{label}</dt>
            <dd className="mt-1 text-xl font-semibold">{value}</dd>
          </Card>
        ))}
      </dl>
      <h2 className="mt-8 text-lg font-semibold">Reports</h2>
      <Form method="get" className="mt-3 flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="status" className="text-sm font-medium text-ink">
            Status
          </label>
          {/* Remounts when the filter changes by navigation, so it shows the applied one. */}
          <select
            key={status}
            id="status"
            name="status"
            defaultValue={status}
            className={selectClass}
          >
            {Object.entries(STATUS_LABELS).map(([value, label]) => (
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
      {reports.length === 0 ? (
        <p className="mt-4 text-muted">No reports here.</p>
      ) : (
        <ul className="mt-4 grid gap-4">
          {reports.map((report) => (
            <ReportItem key={report.id} report={report} />
          ))}
        </ul>
      )}
      <Pager newestHref={newestHref} olderHref={olderHref} />
      <h2 className="mt-8 text-lg font-semibold">Latest actions</h2>
      {audit.length === 0 ? (
        <p className="mt-3 text-muted">No actions yet.</p>
      ) : (
        <ul className="mt-3 divide-y divide-border">
          {audit.map((entry) => (
            <li key={entry.id} className="py-3 text-sm">
              <p className="break-words">
                {entry.admin} {ACTION_LABELS[entry.action]} {TARGET_LABELS[entry.targetType]}{" "}
                {entry.handle ?? entry.targetId}
                {entry.title && ` / ${entry.title}`}
              </p>
              {entry.note && (
                <p className="mt-1 break-words whitespace-pre-wrap text-muted">{entry.note}</p>
              )}
              <p className="mt-1 text-muted">{entry.time}</p>
            </li>
          ))}
        </ul>
      )}
      <SignOutAll />
    </AdminPage>
  );
}
