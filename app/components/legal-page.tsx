import type { ReactNode } from "react";
import { Link } from "react-router";

import { ThemeToggle } from "~/components/ui/theme-toggle";

export const LEGAL_LAST_UPDATED = "22 December 2026";
export const LEGAL_CONTACT = "profile.princeraj@gmail.com";

// The frame of /privacy and /terms on the marketing site: heading, date and plain prose.
export function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="mx-auto max-w-2xl p-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">{title}</h1>
        <ThemeToggle />
      </header>
      <p className="mt-2 text-sm text-muted">Last updated: {LEGAL_LAST_UPDATED}</p>
      <div className="mt-6 grid gap-3 leading-relaxed [&_h2]:mt-5 [&_h2]:text-lg [&_h2]:font-semibold [&_ul]:grid [&_ul]:list-disc [&_ul]:gap-1 [&_ul]:pl-5">
        {children}
      </div>
      <footer className="mt-10 flex gap-4 text-sm">
        <Link className="underline" to="/">
          Home
        </Link>
        <Link className="underline" to="/privacy">
          Privacy
        </Link>
        <Link className="underline" to="/terms">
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
