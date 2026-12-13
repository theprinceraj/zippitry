import { createContext } from "react-router";

// Which part of Zippitry a request's host serves (SPEC §9). One Worker serves all three.
export type Site =
  // offRoot: a host outside ROOT_DOMAIN (workers.dev, PR previews), where subdomains don't exist.
  | { kind: "marketing"; offRoot: boolean }
  | { kind: "dashboard" }
  | { kind: "creator"; handle: string };

// What the Worker does with a host, before React Router sees the request.
export type HostRoute =
  | { kind: "site"; site: Site }
  | { kind: "redirect"; to: string }
  | { kind: "not-found" };

// SPEC §9. `app` is listed so no creator can claim it, even though it routes to the dashboard.
export const RESERVED_HANDLES: ReadonlySet<string> = new Set([
  "www",
  "app",
  "api",
  "admin",
  "mail",
  "cdn",
  "static",
  "assets",
  "help",
  "support",
  "blog",
  "docs",
  "status",
  "dev",
  "staging",
]);

// 3-30 chars: lowercase letters, digits and inner hyphens. Always a valid DNS label.
const HANDLE_PATTERN = /^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/;

export function isValidHandle(handle: string): boolean {
  return HANDLE_PATTERN.test(handle) && !RESERVED_HANDLES.has(handle);
}

const trimDot = (name: string) => name.toLowerCase().replace(/\.$/, "");

// `hostname` is URL.hostname (lowercase, no port); `rootDomain` is the ROOT_DOMAIN var.
export function routeHost(hostname: string, rootDomain: string): HostRoute {
  const root = trimDot(rootDomain);
  // An unset var would quietly turn every host into "off-root marketing".
  if (!root) throw new Error("ROOT_DOMAIN is not set");
  const host = trimDot(hostname);
  if (host === root) return { kind: "site", site: { kind: "marketing", offRoot: false } };
  if (!host.endsWith(`.${root}`))
    return { kind: "site", site: { kind: "marketing", offRoot: true } };

  const label = host.slice(0, -root.length - 1);
  if (label === "app") return { kind: "site", site: { kind: "dashboard" } };
  if (label === "www") return { kind: "redirect", to: root };
  // Reserved names, empty labels, multi-level subdomains (a.b.<root>) and anything that can't be a handle.
  if (!isValidHandle(label)) return { kind: "not-found" };
  return { kind: "site", site: { kind: "creator", handle: label } };
}

// Set by the Worker on every request React Router handles.
export const siteContext = createContext<Site>();
