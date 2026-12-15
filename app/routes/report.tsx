import { env } from "cloudflare:workers";
import { useState } from "react";
import { data, Form, type HeadersFunction, redirect, useNavigation } from "react-router";

import { Turnstile } from "~/components/turnstile";
import { Button } from "~/components/ui/button";
import { ThemeToggle } from "~/components/ui/theme-toggle";
import { REPORT_ACTION, REPORT_DETAILS_MAX, REPORT_REASON_LABELS } from "~/lib/report";
import { siteContext } from "~/lib/site";
import { creatorTenant } from "~/server/creator";
import type { Db } from "~/server/db/client";
import { reportDetailsSchema, reportReasonSchema } from "~/server/db/schema";
import { clientNetwork, isRateLimited } from "~/server/rate-limit";
import { saveReport } from "~/server/repo/reports";
import { getPublishedResourceBySlug } from "~/server/repo/resources";
import type { TenantScope } from "~/server/repo/scope";
import { turnstileKeys, verifyTurnstile } from "~/server/turnstile";

import type { Route } from "./+types/report";

const notFound = () => new Response("Not Found", { status: 404 });

// The resource named by `?resource=<slug>`. Undefined reports the whole page: a draft, suspended
// or unknown slug looks the same as none.
async function reportedResource(request: Request, scope: TenantScope, db: Db) {
  const slug = new URL(request.url).searchParams.get("resource");
  return slug ? getPublishedResourceBySlug(scope, db, slug) : undefined;
}

// `<handle>.<root>/report` (SPEC §7, §8): anyone reports the creator's page or one resource to us.
export async function loader({ context, request }: Route.LoaderArgs) {
  const site = context.get(siteContext);
  if (site.kind !== "creator") throw notFound();
  const { tenant, scope, db } = await creatorTenant(site.handle);
  const sent = new URL(request.url).searchParams.has("sent");
  const resource = sent ? undefined : await reportedResource(request, scope, db);
  return {
    creatorName: tenant.displayName,
    handle: tenant.handle,
    resource: resource ? { title: resource.title, href: `/r/${resource.slug}` } : null,
    sent,
    // Public; Turnstile's script loads only when this is set (ADR-0004).
    siteKey: sent ? null : (turnstileKeys(env)?.siteKey ?? null),
  };
}

type Failure = {
  error?: string;
  errors?: { reason?: string; details?: string };
  // What was typed, to show again.
  reason?: string;
  details?: string;
};

const fail = (failure: Failure, status: number) => data(failure, { status });

// Stores an anonymous report: nothing about the visitor is kept, and the details are never logged.
export async function action({ context, request }: Route.ActionArgs) {
  const site = context.get(siteContext);
  if (site.kind !== "creator") throw notFound();
  // The Worker refuses a foreign Origin (SPEC §10); this post also needs one, its own.
  if (request.headers.get("Origin") !== new URL(request.url).origin) {
    throw new Response("Forbidden", { status: 403 });
  }
  const { scope, db } = await creatorTenant(site.handle);
  if (await isRateLimited(env.FORM_LIMITER, `report:${clientNetwork(request)}`)) {
    return fail(
      { error: "Too many reports from your network. Wait a minute, then try again." },
      429,
    );
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail({ error: "The report could not be read. Try again." }, 400);
  }
  const text = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value : "";
  };
  const typed = { reason: text("reason"), details: text("details") };
  const reason = reportReasonSchema.safeParse(typed.reason);
  const details = reportDetailsSchema.safeParse(typed.details);
  if (!reason.success || !details.success) {
    const errors = {
      reason: reason.success ? undefined : "Choose a reason.",
      details: details.success ? undefined : `Use at most ${REPORT_DETAILS_MAX} characters.`,
    };
    return fail({ errors, ...typed }, 400);
  }
  const check = await verifyTurnstile(env, {
    token: form.get("cf-turnstile-response"),
    hostname: new URL(request.url).hostname,
    action: REPORT_ACTION,
  });
  if (check === "failed") {
    const error = "The bot check failed. Complete it again, then press Send report.";
    return fail({ error, ...typed }, 400);
  }
  if (check === "unavailable") {
    const error = "The bot check could not run. Wait a moment, then press Send report again.";
    return fail({ error, ...typed }, 503);
  }
  try {
    const resource = await reportedResource(request, scope, db);
    await saveReport(scope, db, {
      resourceId: resource?.id ?? null,
      reason: reason.data,
      details: details.data || null,
    });
  } catch {
    console.error("saving a report failed");
    return fail(
      { error: "Your report could not be saved. Press Send report again.", ...typed },
      503,
    );
  }
  // A new page, so a refresh does not send the report again.
  return redirect("/report?sent=1", {
    status: 303,
    headers: { "Cache-Control": "private, no-store" },
  });
}

// Keeps the root's Vary: Cookie.
export const headers: HeadersFunction = ({ parentHeaders }) => {
  const merged = new Headers(parentHeaders);
  merged.set("Cache-Control", "private, no-store");
  return merged;
};

export function meta({ loaderData }: Route.MetaArgs) {
  return [
    { title: loaderData ? `Report · ${loaderData.creatorName}` : "Zippitry" },
    { name: "robots", content: "noindex" },
  ];
}

const fieldClass =
  "w-full rounded-md border border-border-strong bg-surface px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

export default function Report({ loaderData, actionData }: Route.ComponentProps) {
  const { creatorName, handle, resource, sent, siteKey } = loaderData;
  return (
    <main className="mx-auto max-w-xl px-4 py-8 sm:px-8">
      <header className="flex items-center justify-between gap-3">
        {/* A plain link: a full load drops Turnstile's script (ADR-0004). */}
        <a href={resource?.href ?? "/"} className="min-w-0 truncate text-sm text-muted underline">
          Back to {resource?.title ?? creatorName}
        </a>
        <ThemeToggle />
      </header>
      {sent ? (
        <div role="status">
          <h1 className="mt-6 font-display text-4xl text-ink">Report sent</h1>
          <p className="mt-2 text-muted">Thank you. The Zippitry team will look at it.</p>
        </div>
      ) : (
        <>
          <h1 className="mt-6 font-display text-4xl text-ink">
            {resource ? "Report this resource" : "Report this page"}
          </h1>
          <p className="mt-2 break-words text-ink">
            {resource ? `“${resource.title}” by ` : ""}
            {creatorName} (@{handle})
          </p>
          <p className="mt-2 text-sm text-muted">
            Your report goes to the Zippitry team. It is anonymous: we don&apos;t store who sent it,
            and the creator is not told.
          </p>
          {siteKey ? (
            <ReportForm siteKey={siteKey} result={actionData} />
          ) : (
            <p className="mt-6 text-ink">
              Reports can&apos;t be sent right now. Please try again later.
            </p>
          )}
        </>
      )}
    </main>
  );
}

function ReportForm({ siteKey, result }: { siteKey: string; result?: Failure }) {
  // Turnstile has issued a token that is still good.
  const [hasToken, setHasToken] = useState(false);
  const submitting = useNavigation().state === "submitting";
  const errors = result?.errors;
  return (
    // Posts to this URL, so `?resource=` goes with it.
    <Form method="post" className="mt-6 grid gap-4">
      <div className="flex flex-col gap-1.5">
        <label htmlFor="reason" className="text-sm font-medium text-ink">
          Reason
        </label>
        <select
          id="reason"
          name="reason"
          required
          defaultValue={result?.reason ?? ""}
          aria-describedby={errors?.reason ? "reason-error" : undefined}
          aria-invalid={errors?.reason ? true : undefined}
          className={`h-10 ${fieldClass}`}
        >
          <option value="">Choose a reason</option>
          {Object.entries(REPORT_REASON_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        {errors?.reason && (
          <p id="reason-error" role="alert" className="text-sm text-danger">
            {errors.reason}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor="details" className="text-sm font-medium text-ink">
          Details (optional)
        </label>
        <textarea
          id="details"
          name="details"
          rows={5}
          defaultValue={result?.details}
          maxLength={REPORT_DETAILS_MAX}
          aria-describedby="details-hint"
          aria-invalid={errors?.details ? true : undefined}
          className={`py-2 ${fieldClass}`}
        />
        <p
          id="details-hint"
          role={errors?.details ? "alert" : undefined}
          className={`text-sm ${errors?.details ? "text-danger" : "text-muted"}`}
        >
          {errors?.details ??
            `What is wrong, and where? Up to ${REPORT_DETAILS_MAX} characters. Leave out your name and contact details.`}
        </p>
      </div>
      <Turnstile siteKey={siteKey} action={REPORT_ACTION} result={result} onToken={setHasToken} />
      <noscript>
        <p className="text-sm text-danger">
          This form needs JavaScript: it runs a Cloudflare check that you are not a bot. Turn
          JavaScript on and reload the page to send a report.
        </p>
      </noscript>
      {result?.error && (
        <p role="alert" className="text-sm text-danger">
          {result.error}
        </p>
      )}
      <Button type="submit" disabled={submitting || !hasToken} className="justify-self-start">
        {submitting ? "Sending…" : "Send report"}
      </Button>
    </Form>
  );
}
