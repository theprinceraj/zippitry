import { useFetcher, useLocation, useRouteLoaderData } from "react-router";

import { THEME_FETCHER_KEY, type ThemePreference } from "~/lib/theme";
import type { loader as rootLoader } from "~/root";

const options: { value: ThemePreference; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

// A plain POST form, so it works before (or without) JS; with JS the fetcher submits it in place
// and the root loader revalidates to apply the theme without a reload.
export function ThemeToggle({ className = "" }: { className?: string }) {
  const fetcher = useFetcher({ key: THEME_FETCHER_KEY });
  const location = useLocation();
  const saved = useRouteLoaderData<typeof rootLoader>("root")?.theme ?? "system";
  const pending = fetcher.formData?.get("theme");
  const current = typeof pending === "string" ? pending : saved;

  return (
    <fetcher.Form method="post" action="/_theme" preventScrollReset className={className}>
      {/* No hash: a redirect to a #fragment scrolls to the anchor, which preventScrollReset can't stop. */}
      <input type="hidden" name="redirectTo" value={location.pathname + location.search} />
      <div
        role="group"
        aria-label="Theme"
        className="inline-flex rounded-full border border-border-strong bg-subtle p-0.5"
      >
        {options.map(({ value, label }) => (
          <button
            key={value}
            type="submit"
            name="theme"
            value={value}
            aria-pressed={current === value}
            className="h-8 rounded-full px-3 text-sm font-medium text-muted transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-pressed:bg-surface aria-pressed:text-ink aria-pressed:shadow-card"
          >
            {label}
          </button>
        ))}
      </div>
    </fetcher.Form>
  );
}
