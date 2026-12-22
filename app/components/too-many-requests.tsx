export const TOO_MANY_REQUESTS =
  "Too many requests came from your network. Wait a minute, then try again.";

// What a 429 shows in place of the page: from the root ErrorBoundary when React Router's client
// met it, and as a page of its own otherwise (app/server/public-limits.tsx).
export function TooManyRequests() {
  return (
    <main className="mx-auto max-w-xl px-4 py-16 sm:px-8">
      <h1 className="font-semibold tracking-tight text-4xl text-ink">Too many requests</h1>
      <p className="mt-2 text-muted">{TOO_MANY_REQUESTS}</p>
      {/* A plain link to this address: a fresh GET, also after a refused form post. */}
      <a
        href=""
        className="mt-6 inline-flex h-10 items-center rounded-full bg-accent px-4 text-sm font-medium text-accent-foreground hover:bg-accent/85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        Try again
      </a>
    </main>
  );
}
