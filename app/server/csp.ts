// The Content-Security-Policy of every page (SPEC §10). On creator hosts it enforces "no third-party
// scripts" (ADR-0004): only our own files, this response's inline scripts and Turnstile may run.
import { createContext } from "react-router";

import { routeHost } from "~/lib/site";

import { postHogClient } from "./posthog";

// This request's nonce, for the inline scripts entry.server.tsx renders.
export const nonceContext = createContext<string>();

// 128 random bits, new for every request.
export function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}

const TURNSTILE = "https://challenges.cloudflare.com";
// For everything that is not a page, and the least any answer gets: nobody may frame us.
export const NO_FRAMING = "frame-ancestors 'none'";

export function pagePolicy(hostname: string, rootDomain: string, nonce: string): string {
  const route = routeHost(hostname, rootDomain);
  const script = ["'self'", `'nonce-${nonce}'`];
  const directives = ["object-src 'none'", "base-uri 'none'", NO_FRAMING];
  if (route.kind === "site" && route.site.kind === "creator") {
    script.push(TURNSTILE);
    directives.push(`frame-src ${TURNSTILE}`);
  } else if (route.kind === "site") {
    // Null on creator hosts and while PostHog is off. Its script loads more of itself from the assets
    // host, and session replay compresses in a blob worker.
    const analytics = postHogClient(route.site, null);
    if (analytics) {
      script.push(analytics.assets);
      directives.push("worker-src 'self' blob:");
    }
  }
  return [`script-src ${script.join(" ")}`, ...directives].join("; ");
}
