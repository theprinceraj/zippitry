import { env } from "cloudflare:workers";
import { useEffect } from "react";
import {
  isRouteErrorResponse,
  Link,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useFetcher,
  useLocation,
  useRouteLoaderData,
} from "react-router";

import type { Route } from "./+types/root";
import type { PostHogClient } from "./lib/posthog";
import "./app.css";
import { TooManyRequests } from "./components/too-many-requests";
import { marketingUrls, siteContext } from "./lib/site";
import { isThemePreference, parseThemeCookie, THEME_FETCHER_KEY } from "./lib/theme";
import { skipSourceRevalidation } from "./lib/use-referrer-source";
import { postHogClient } from "./server/posthog";
import { storageBrokenContext, userContext } from "./server/session";

// Theme from the cookie, so the first paint is already in the chosen theme (null = System).
// `storageBroken` is set only on app.<root>, from the session lookup, so it costs no query.
// `analytics` (PostHog) is null on creator hosts (SPEC §8a) and when POSTHOG_KEY is empty.
export function loader({ request, context }: Route.LoaderArgs) {
  return {
    theme: parseThemeCookie(request.headers.get("Cookie")),
    storageBroken: context.get(storageBrokenContext),
    analytics: postHogClient(context.get(siteContext), context.get(userContext)?.id ?? null),
    // The marketing homepage, for the error page.
    zippitry: marketingUrls(request.url, env.ROOT_DOMAIN).home,
  };
}

// The HTML differs by the theme cookie; keep any cache from serving one theme to everyone.
// React Router uses the deepest route's `headers`: a child route that exports its own must keep
// `parentHeaders` (or at least Vary: Cookie).
export const headers: Route.HeadersFunction = () => ({ Vary: "Cookie" });

// A creator page adding `s` to its URL (#130) changes nothing here either.
export const shouldRevalidate = skipSourceRevalidation;

export const links: Route.LinksFunction = () => [
  // The .ico is for browsers without SVG icons; `sizes` keeps Chrome from preferring it.
  { rel: "icon", href: "/favicon.ico", sizes: "32x32" },
  { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" },
  { rel: "apple-touch-icon", href: "/apple-touch-icon.png" },
  {
    rel: "preload",
    href: "/fonts/geist-latin.woff2",
    as: "font",
    type: "font/woff2",
    crossOrigin: "anonymous",
  },
];

// After hydration, on app.<root> and the marketing site only (SPEC §8a). A lazy import: creator
// pages never name or fetch the module. Primitives as deps: the client object is new every load.
function usePostHog(client: PostHogClient | null) {
  const { key = "", host = "", assets = "", distinctId = null, dashboard = false } = client ?? {};
  useEffect(() => {
    if (!key) return;
    void import("./lib/posthog").then(({ startPostHog }) =>
      startPostHog({ key, host, assets, distinctId, dashboard }),
    );
  }, [key, host, assets, distinctId, dashboard]);
}

export function Layout({ children }: { children: React.ReactNode }) {
  // Undefined when the root loader itself failed; the page then falls back to System.
  const root = useRouteLoaderData<typeof loader>("root");
  const saved = root?.theme ?? undefined;
  usePostHog(root?.analytics ?? null);
  // While the toggle's request is in flight, show the chosen theme at once instead of waiting
  // for the cookie round trip and the loader revalidation that follows it.
  const pending = useFetcher({ key: THEME_FETCHER_KEY }).formData?.get("theme");
  const theme = isThemePreference(pending) ? (pending === "system" ? undefined : pending) : saved;
  return (
    <html lang="en" data-theme={theme}>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <Meta />
        <Links />
      </head>
      <body>
        {root?.storageBroken && (
          <p role="alert" className="bg-danger-soft px-4 py-2 text-center text-sm text-danger">
            Your Cloudflare storage stopped working, so visitors can't download files kept there.{" "}
            <Link to="/storage" className="font-medium underline">
              Reconnect
            </Link>
          </p>
        )}
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  const zippitry = useRouteLoaderData<typeof loader>("root")?.zippitry;
  const { pathname } = useLocation();
  let title = "Something went wrong";
  let details = "An unexpected error occurred. Try again in a moment.";
  let stack: string | undefined;
  // This host's own home is no use when it is the page that failed.
  let homeWorks = pathname !== "/";

  if (isRouteErrorResponse(error)) {
    if (error.status === 429) return <TooManyRequests />;
    if (error.status === 404) {
      title = "Page not found";
      details = "The requested page could not be found.";
    } else if (error.status === 451) {
      // A suspended creator's site (SPEC §4): every page of it answers this.
      title = "Unavailable";
      details = "This page is unavailable.";
      homeWorks = false;
    } else {
      details = error.statusText || details;
    }
  } else if (import.meta.env.DEV && error && error instanceof Error) {
    details = error.message;
    stack = error.stack;
  }

  return (
    <main className="mx-auto max-w-xl px-4 py-16 sm:px-8">
      <h1 className="text-4xl font-semibold tracking-tight">{title}</h1>
      <p className="mt-2 text-muted">{details}</p>
      {/* Plain links: a fresh load, which also recovers from a broken client state. */}
      <a
        href={homeWorks ? "/" : (zippitry ?? "/")}
        className="mt-6 inline-flex h-10 items-center rounded-md border border-border-strong px-4 text-sm font-medium transition-colors hover:bg-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        {homeWorks ? "Go to the home page" : "Go to Zippitry"}
      </a>
      {stack && (
        <pre className="mt-8 w-full overflow-x-auto rounded-md bg-subtle p-4 text-sm">
          <code>{stack}</code>
        </pre>
      )}
    </main>
  );
}
