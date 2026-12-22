// Shared by /admin and /admin/suspended (SPEC §8).
import type { ReactNode } from "react";
import { Link, NavLink } from "react-router";

import { Logo } from "~/components/logo";
import { PageHeader } from "~/components/ui/page-header";
import { Textarea } from "~/components/ui/textarea";
import { AUDIT_NOTE_MAX } from "~/lib/admin";

const PAGES = [
  { to: "/admin", label: "Reports" },
  { to: "/admin/suspended", label: "Suspended" },
];

// Not the dashboard's frame: an admin may have no workspace, and so none of its screens.
export function AdminPage({
  title,
  result,
  children,
}: {
  title: string;
  result?: { ok: boolean; message: string };
  children: ReactNode;
}) {
  return (
    <>
      <header className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-border bg-subtle px-4 py-2 sm:px-8">
        <Logo className="h-8" />
        <nav aria-label="Admin" className="flex gap-0.5">
          {PAGES.map(({ to, label }) => (
            <NavLink
              key={to}
              to={to}
              end
              className="rounded-md px-3 py-2 text-sm font-medium text-muted hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring aria-[current=page]:bg-tint aria-[current=page]:text-tint-ink"
            >
              {label}
            </NavLink>
          ))}
        </nav>
      </header>
      <main className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-8 sm:py-10">
        <PageHeader title={title} />
        {result && (
          <p role="status" className={`mt-2 text-sm ${result.ok ? "text-muted" : "text-danger"}`}>
            {result.message}
          </p>
        )}
        {children}
      </main>
    </>
  );
}

// A textarea, so Enter adds a line instead of pressing the form's first button.
export function NoteField() {
  return <Textarea label="Note (optional)" name="note" rows={1} maxLength={AUDIT_NOTE_MAX} />;
}

// Creator pages are another origin, and hold other people's content.
export function PublicLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="break-words underline underline-offset-4 hover:text-muted"
    >
      {children}
    </a>
  );
}

export function Pager({
  newestHref,
  olderHref,
}: {
  newestHref: string | null;
  olderHref: string | null;
}) {
  if (!newestHref && !olderHref) return null;
  return (
    <nav aria-label="Pages" className="mt-6 flex justify-between gap-4">
      {newestHref ? (
        <Link
          className="rounded-sm font-medium underline underline-offset-4 hover:text-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          to={newestHref}
        >
          Newest
        </Link>
      ) : (
        <span />
      )}
      {olderHref && (
        <Link
          className="rounded-sm font-medium underline underline-offset-4 hover:text-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          to={olderHref}
        >
          Older
        </Link>
      )}
    </nav>
  );
}
