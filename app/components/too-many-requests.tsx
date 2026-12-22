import { PageHeader } from "~/components/ui/page-header";

export const TOO_MANY_REQUESTS =
  "Too many requests came from your network. Wait a minute, then try again.";

// What a 429 shows in place of the page: from the root ErrorBoundary when React Router's client
// met it, and as a page of its own otherwise (app/server/public-limits.tsx).
export function TooManyRequests() {
  return (
    <main className="mx-auto max-w-xl px-4 py-16 sm:px-8">
      <PageHeader title="Too many requests" description={TOO_MANY_REQUESTS} />
      {/* A plain link to this address: a fresh GET, also after a refused form post. */}
      <a
        href=""
        className="mt-6 flex h-12 items-center justify-center rounded-md bg-accent px-5 font-medium text-accent-foreground transition-colors hover:bg-accent/85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:inline-flex"
      >
        Try again
      </a>
    </main>
  );
}
