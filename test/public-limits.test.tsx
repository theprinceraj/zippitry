import { env, exports } from "cloudflare:workers";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { TOO_MANY_REQUESTS } from "~/components/too-many-requests";
import { ErrorBoundary } from "~/root";
import { getDb } from "~/server/db/client";
import { users } from "~/server/db/schema";
import { limitPublicRequest } from "~/server/public-limits";
import { createTenant } from "~/server/repo/tenants";

import wranglerConfig from "../wrangler.jsonc?raw";
import { handleCacheEntry } from "./handle-cache";

afterEach(() => vi.restoreAllMocks());

// A network per test, so counts never mix.
let networks = 0;
const newIp = () => `203.0.113.${++networks}`;

const APP = "http://app.localhost";
// No workspace has this handle, so a request that gets past the limit answers 404.
const CREATOR = "http://nobody-here.localhost";

function send(url: string, ip?: string, init: { method?: string; cookie?: string } = {}) {
  const headers = new Headers({ Origin: new URL(url).origin, Cookie: init.cookie ?? "" });
  if (ip) headers.set("CF-Connecting-IP", ip);
  return exports.default.fetch(url, { method: init.method, headers, redirect: "manual" });
}

type Limit = 30 | 120 | 600 | 3000;
// Uses up one row's whole count for a network.
const useUp = (limit: Limit, name: string, ip: string) =>
  env[`NETWORK_LIMITER_${limit}`].limit({ key: `${name}:${ip}`, delta: limit });

// The first request loads the whole app, which can outlast one test's timeout.
beforeAll(async () => {
  await send(`${CREATOR}/`);
}, 60_000);

describe("public rate limits", () => {
  it.each<[string, string, Limit, string]>([
    ["GET", `${CREATOR}/api/e`, 120, "api"],
    ["POST", `${CREATOR}/api/e`, 120, "api"],
    ["POST", `${APP}/api/e`, 120, "api"],
    ["POST", "http://localhost/api/e", 120, "api"],
    ["GET", `${CREATOR}/`, 600, "page"],
    ["GET", `${CREATOR}/r/guide`, 600, "page"],
    ["GET", `${CREATOR}/report`, 600, "page"],
    ["GET", `${CREATOR}/made-up`, 600, "page"],
    ["POST", `${CREATOR}/`, 600, "page"],
    ["POST", `${CREATOR}/r/guide`, 120, "unlock"],
    ["GET", `${CREATOR}/d/some-file`, 120, "download"],
    ["GET", `${CREATOR}/_img/x.png`, 3000, "image"],
    ["GET", `${APP}/_img/x.png`, 3000, "image"],
    ["GET", `${APP}/auth/google`, 30, "sign-in"],
    ["GET", `${APP}/auth/x`, 30, "sign-in"],
    ["GET", `${APP}/auth/google/callback?code=c&state=s`, 30, "sign-in-callback"],
    ["GET", `${APP}/auth/x/callback`, 30, "sign-in-callback"],
    // Spellings that reach the same route.
    ["GET", `${APP}/AUTH/google/`, 30, "sign-in"],
    ["GET", `${APP}/%61uth/google.data`, 30, "sign-in"],
    ["POST", `${CREATOR}/r/guide.data`, 120, "unlock"],
    ["GET", `${CREATOR}/_.data`, 600, "page"],
    // Not served as images, so these are pages.
    ["GET", `${CREATOR}/_IMG/x.png`, 600, "page"],
    ["GET", `${CREATOR}/%5Fimg/x.png`, 600, "page"],
    ["GET", `${CREATOR}/_img`, 600, "page"],
  ])("%s %s allows %i a minute per network (%s)", async (method, url, limit, name) => {
    const ip = newIp();
    expect((await send(url, ip, { method })).status).not.toBe(429);
    await useUp(limit, name, ip);
    const res = await send(url, ip, { method });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("x-request-id")).toBeTruthy();
    // Another network is not affected.
    expect((await send(url, newIp(), { method })).status).not.toBe(429);
  });

  it("counts real requests: the 31st sign-in start in a minute is refused", async () => {
    const ip = newIp();
    for (let i = 0; i < 30; i++) {
      expect((await send(`${APP}/auth/google`, ip)).status).toBe(302);
    }
    expect((await send(`${APP}/auth/google`, ip)).status).toBe(429);
    // Its callback is counted apart.
    expect((await send(`${APP}/auth/google/callback`, ip)).status).toBe(302);
  });

  it("adds up requests to different subdomains and refuses them before the tenant lookup", async () => {
    const ip = newIp();
    await useUp(600, "page", ip);
    expect((await send("http://flood-one.localhost/", ip)).status).toBe(429);
    expect((await send("http://flood-two.localhost/r/x", ip)).status).toBe(429);
    // The lookup would have cached the unknown handle.
    expect(await env.KV.get("tenant-by-handle:flood-one")).toBeNull();
    expect((await send("http://flood-one.localhost/", newIp())).status).toBe(404);
    expect(await handleCacheEntry("flood-one")).toEqual({ ref: null });
  });

  it("keeps a page readable when only its unlock posts are over the limit", async () => {
    const db = getDb(env.DB);
    const [user] = await db.insert(users).values({ name: "Creator" }).returning();
    const handle = `l-${user.id.slice(-12)}`;
    const ctx = { db, kv: env.KV };
    await createTenant(ctx, { ownerUserId: user.id, handle, displayName: "Name" });
    const ip = newIp();
    await useUp(120, "unlock", ip);
    expect((await send(`http://${handle}.localhost/r/x`, ip, { method: "POST" })).status).toBe(429);
    expect((await send(`http://${handle}.localhost/`, ip)).status).toBe(200);
  });

  it("does not limit the dashboard, marketing or the route list", async () => {
    const ip = newIp();
    for (const [limit, name] of [
      [120, "api"],
      [600, "page"],
      [30, "sign-in"],
    ] as const) {
      await useUp(limit, name, ip);
    }
    for (const url of [`${APP}/login`, "http://localhost/", `${CREATOR}/__manifest`]) {
      expect((await send(url, ip)).status).not.toBe(429);
    }
  });

  it("lets requests through without an address or when the limiter is missing", async () => {
    await useUp(600, "page", "unknown");
    expect((await send(`${CREATOR}/`)).status).toBe(404);

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const request = new Request(`${CREATOR}/`, { headers: { "CF-Connecting-IP": newIp() } });
    const broken = Object.assign({}, env, { NETWORK_LIMITER_600: undefined });
    const site = { kind: "creator", handle: "nobody-here" } as const;
    expect(await limitPublicRequest(request, broken, site)).toBeNull();
    expect(error).toHaveBeenCalledOnce();
  });
});

describe("the 429 answer", () => {
  it("is a page in the visitor's theme for pages and forms", async () => {
    const ip = newIp();
    await useUp(600, "page", ip);
    await useUp(120, "unlock", ip);
    const dark = await send(`${CREATOR}/`, ip, { cookie: "theme=dark" });
    expect(dark.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    const html = await dark.text();
    expect(html).toMatch(/^<!DOCTYPE html><html lang="en" data-theme="dark">/);
    expect(html).toContain(TOO_MANY_REQUESTS);
    expect(html).toContain("Try again</a>");
    expect(html).toMatch(/<link rel="stylesheet" href="[^"]+"/);
    expect(html).not.toContain("<script");

    // No theme cookie: the CSS follows the system.
    const system = await send(`${CREATOR}/r/guide`, ip, { method: "POST" });
    expect(await system.text()).toMatch(/^<!DOCTYPE html><html lang="en"><head>/);
  });

  it("is JSON on /api/*", async () => {
    const ip = newIp();
    await useUp(120, "api", ip);
    const res = await send(`${CREATOR}/api/e`, ip, { method: "POST" });
    expect(await res.json()).toEqual({ error: TOO_MANY_REQUESTS });
  });

  it("is plain text for React Router's client, which the root ErrorBoundary shows", async () => {
    const ip = newIp();
    await useUp(120, "unlock", ip);
    const res = await send(`${CREATOR}/r/guide.data`, ip, { method: "POST" });
    // With this header the client would try to decode the body instead.
    expect(res.headers.has("X-Remix-Response")).toBe(false);
    const data = await res.text();
    expect(data).toBe(TOO_MANY_REQUESTS);

    const error = { status: res.status, statusText: "", data, internal: false };
    const Page = createRoutesStub([{ id: "root", path: "*", ErrorBoundary }]);
    const html = renderToStaticMarkup(<Page hydrationData={{ errors: { root: error } }} />);
    expect(html).toContain("Too many requests</h1>");
    expect(html).toContain(TOO_MANY_REQUESTS);
  });
});

it("every environment has the same limits, under its own namespace ids", () => {
  const limits = [
    ...wranglerConfig.matchAll(
      /"name": "(\w+_LIMITER\w*)",\s*"namespace_id": "(\d+)",\s*"simple": \{ "limit": (\d+), "period": (\d+) \}/g,
    ),
  ].map(([, name, id, limit, period]) => ({ name, id, rate: `${name} ${limit}/${period}` }));
  expect(limits).toHaveLength(18);
  expect(new Set(limits.map((l) => l.id)).size).toBe(18);
  const rates = limits.map((l) => l.rate);
  expect(rates.slice(6, 12)).toEqual(rates.slice(0, 6));
  expect(rates.slice(12)).toEqual(rates.slice(0, 6));
  // A NETWORK_LIMITER's name is its limit.
  const named = rates.filter((rate) => rate.startsWith("NETWORK_"));
  expect(named.filter((rate) => !/^NETWORK_LIMITER_(\d+) \1\/60$/.test(rate))).toEqual([]);
});
