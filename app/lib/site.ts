import { createContext } from "react-router";

import { isValidHandle } from "./handle";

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

// A creator's site, `<handle>.<root>/`, on the scheme and port of `requestUrl` (dev uses a port).
export function creatorSiteUrl(requestUrl: string, rootDomain: string, handle: string): string {
  const url = new URL("/", requestUrl);
  url.hostname = `${handle}.${trimDot(rootDomain)}`;
  return url.toString();
}

// The marketing homepage and the sign-in page, on the scheme and port of `requestUrl`. On a host
// outside the root (a PR preview) they are those of ROOT_DOMAIN. Staging's root is a workers.dev
// address, which has no app.<root>, so sign-in links there and on previews lead nowhere (SPEC §9).
export function marketingUrls(requestUrl: string, rootDomain: string) {
  const root = trimDot(rootDomain);
  const home = new URL("/", requestUrl);
  home.hostname = root;
  const signIn = new URL("/login", requestUrl);
  signIn.hostname = `app.${root}`;
  return { host: home.host, home: home.toString(), signIn: signIn.toString() };
}

// Set by the Worker on every request React Router handles.
export const siteContext = createContext<Site>();
