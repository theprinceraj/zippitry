import type { ReactNode } from "react";
import { Link } from "react-router";

import { Logo } from "~/components/logo";
import { ThemeToggle } from "~/components/ui/theme-toggle";

export const LEGAL_LAST_UPDATED = "22 December 2026";
export const LEGAL_CONTACT = "profile.princeraj@gmail.com";

// The frame of /privacy and /terms on the marketing site: heading, date and plain prose.
export function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="mx-auto max-w-2xl px-4 pb-8 sm:px-8">
      <header className="flex flex-wrap items-center justify-between gap-3 py-5">
        <Link
          to="/"
          className="rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <Logo className="h-10" />
        </Link>
        <ThemeToggle />
      </header>
      <h1 className="mt-10 text-4xl font-semibold tracking-tight">{title}</h1>
      <p className="mt-2 text-sm text-muted">Last updated: {LEGAL_LAST_UPDATED}</p>
      <div className="mt-8 grid gap-3 leading-relaxed break-words [&_h2]:mt-8 [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:tracking-tight [&_ul]:grid [&_ul]:list-disc [&_ul]:gap-1 [&_ul]:pl-5">
        {children}
      </div>
      <footer className="mt-14 flex gap-5 border-t border-border pt-6 text-sm text-muted">
        <Link
          className="rounded-sm underline hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          to="/"
        >
          Home
        </Link>
        <Link
          className="rounded-sm underline hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          to="/privacy"
        >
          Privacy
        </Link>
        <Link
          className="rounded-sm underline hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          to="/terms"
        >
          Terms
        </Link>
      </footer>
    </main>
  );
}

export function ContactEmail() {
  return (
    <a className="underline" href={`mailto:${LEGAL_CONTACT}`}>
      {LEGAL_CONTACT}
    </a>
  );
}
