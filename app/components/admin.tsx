// Shared by /admin and /admin/suspended (SPEC §8).
import { useId, type ReactNode } from "react";
import { Link } from "react-router";

import { AUDIT_NOTE_MAX } from "~/lib/admin";

export const selectClass =
  "h-10 w-48 max-w-full rounded-md border border-border-strong bg-surface px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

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
    <main className="mx-auto max-w-3xl p-4 sm:p-8">
      <nav aria-label="Admin" className="flex gap-4 text-sm">
        <Link to="/admin" className="underline">
          Reports
        </Link>
        <Link to="/admin/suspended" className="underline">
          Suspended
        </Link>
      </nav>
      <h1 className="mt-4 text-2xl font-semibold">{title}</h1>
      {result && (
        <p role="status" className={`mt-2 text-sm ${result.ok ? "text-muted" : "text-danger"}`}>
          {result.message}
        </p>
      )}
      {children}
    </main>
  );
}

// A textarea, so Enter adds a line instead of pressing the form's first button.
export function NoteField() {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium text-ink">
        Note (optional)
      </label>
      <textarea
        id={id}
        name="note"
        rows={1}
        maxLength={AUDIT_NOTE_MAX}
        className="rounded-md border border-border-strong bg-surface px-3 py-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      />
    </div>
  );
}

// Creator pages are another origin, and hold other people's content.
export function PublicLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="break-words underline">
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
  );
}
