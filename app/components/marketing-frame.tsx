import type { ReactNode } from "react";
import { Link } from "react-router";

import { Logo } from "~/components/logo";
import { ThemeToggle } from "~/components/ui/theme-toggle";

const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

const FOOTER_LINKS = [
  { to: "/blog", label: "Blog" },
  { to: "/compare", label: "Compare" },
  { to: "/privacy", label: "Privacy" },
  { to: "/terms", label: "Terms" },
];

export function MarketingFooter() {
  return (
    <footer className="mx-auto max-w-6xl px-4 text-sm text-muted sm:px-8">
      <div className="flex flex-wrap items-center justify-between gap-4 border-t border-border py-6">
        <nav aria-label="Footer" className="flex flex-wrap gap-5">
          {FOOTER_LINKS.map(({ to, label }) => (
            <Link key={to} className={`rounded-sm underline hover:text-ink ${focusRing}`} to={to}>
              {label}
            </Link>
          ))}
        </nav>
        <ThemeToggle />
      </div>
    </footer>
  );
}

// The frame of the marketing site's reading pages: the blog, its articles and the comparisons.
export function MarketingFrame({
  signInUrl,
  children,
}: {
  signInUrl: string;
  children: ReactNode;
}) {
  return (
    <>
      <header className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-5 sm:px-8">
        <Link to="/" className={`rounded-md ${focusRing}`}>
          <Logo className="h-10" />
        </Link>
        <a
          href={signInUrl}
          className={`inline-flex h-11 items-center rounded-full bg-ink px-5 font-semibold text-background transition-colors hover:bg-ink/85 ${focusRing}`}
        >
          Create your page
        </a>
      </header>
      <main className="mx-auto max-w-6xl px-4 pt-8 pb-20 sm:px-8 sm:pt-12">{children}</main>
      <MarketingFooter />
    </>
  );
}

export function SignUpPanel({ signInUrl }: { signInUrl: string }) {
  return (
    <aside className="mt-14 rounded-2xl bg-tint p-6 text-tint-ink sm:p-8">
      <p className="text-2xl font-semibold tracking-tight">Give it away. Get the follow.</p>
      <p className="mt-2 max-w-prose">
        Put your prompts, guides and files on one page. Zippitry is free forever.
      </p>
      <a
        href={signInUrl}
        className={`mt-5 inline-flex h-12 items-center rounded-full bg-accent px-6 font-semibold text-accent-foreground transition-colors hover:bg-accent/85 ${focusRing}`}
      >
        Create your page
      </a>
    </aside>
  );
}
