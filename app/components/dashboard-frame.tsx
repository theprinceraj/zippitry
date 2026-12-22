import type { ReactNode } from "react";
import { Form, Link } from "react-router";

import { Logo } from "~/components/logo";
import { ThemeToggle } from "~/components/ui/theme-toggle";

const SCREENS = [
  { id: "resources", to: "/", label: "Resources" },
  { id: "leads", to: "/leads", label: "Leads" },
  { id: "stats", to: "/stats", label: "Stats" },
  { id: "storage", to: "/storage", label: "Storage" },
  { id: "settings", to: "/settings", label: "Settings" },
] as const;

export type DashboardScreen = (typeof SCREENS)[number]["id"];

// The frame of every creator screen on app.<root>: the menu at the side, or across the top on narrow
// screens, where it scrolls sideways. Plain links and forms, so it works without JS.
export function DashboardFrame({
  current,
  children,
}: {
  current: DashboardScreen;
  children: ReactNode;
}) {
  return (
    <div className="lg:grid lg:min-h-dvh lg:grid-cols-[15rem_minmax(0,1fr)]">
      <div className="border-b border-border bg-subtle lg:border-r lg:border-b-0">
        <div className="flex flex-wrap items-center gap-x-4 lg:sticky lg:top-0 lg:h-dvh lg:flex-col lg:items-stretch lg:p-4">
          <Link
            to="/"
            className="ml-4 rounded-md py-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring lg:ml-2 lg:py-2"
          >
            <Logo className="h-8" />
          </Link>
          <nav
            aria-label="Dashboard"
            className="order-last w-full overflow-x-auto px-2 pb-2 [scrollbar-width:none] lg:order-none lg:mt-6 lg:px-0"
          >
            <ul className="flex gap-0.5 lg:flex-col">
              {SCREENS.map(({ id, to, label }) => (
                <li key={id}>
                  <Link
                    to={to}
                    aria-current={id === current ? "page" : undefined}
                    className="block rounded-md px-2 py-2 text-sm sm:px-3 font-medium whitespace-nowrap text-muted hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring aria-[current=page]:bg-tint aria-[current=page]:text-tint-ink"
                  >
                    {label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
          <div className="mr-4 ml-auto flex items-center gap-3 lg:mx-0 lg:mt-auto lg:flex-col lg:items-stretch">
            <ThemeToggle className="max-sm:hidden" />
            <Form method="post" action="/sign-out">
              <button
                type="submit"
                className="rounded-md px-3 py-2 text-sm font-medium text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-ring"
              >
                Sign out
              </button>
            </Form>
          </div>
        </div>
      </div>
      <main className="mx-auto w-full max-w-5xl px-4 py-6 sm:px-8 sm:py-10">
        {children}
        {/* On phones the menu has no room for it. */}
        <ThemeToggle className="mt-12 sm:hidden" />
      </main>
    </div>
  );
}
