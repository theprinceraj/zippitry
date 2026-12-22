import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import worker from "../workers/app";

import { getDb } from "~/server/db/client";
import { users } from "~/server/db/schema";
import { createTenant } from "~/server/repo/tenants";

const db = getDb(env.DB);
const TURNSTILE = "https://challenges.cloudflare.com";

const postHogKey = (key: string) => Object.assign(env, { POSTHOG_KEY: key });
const visit = (url: string, vars: Record<string, string>) =>
  // The handler reads no `cf`, which only Cloudflare fills in.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
  worker.fetch(new Request(url) as Parameters<typeof worker.fetch>[0], { ...env, ...vars });

async function creatorHost() {
  const [user] = await db.insert(users).values({}).returning();
  const handle = `csp-${user.id.slice(-12)}`;
  await createTenant({ db, kv: env.KV }, { ownerUserId: user.id, handle, displayName: "C" });
  return `http://${handle}.localhost`;
}

async function page(url: string) {
  const res = await exports.default.fetch(url);
  const policy = res.headers.get("Content-Security-Policy") ?? "";
  const directive = (name: string) =>
    policy
      .split("; ")
      .find((d) => d.startsWith(`${name} `))
      ?.split(" ")
      .slice(1);
  const scripts = directive("script-src") ?? [];
  const nonce = scripts.find((s) => s.startsWith("'nonce-"))?.slice(7, -1) ?? "";
  return { html: await res.text(), directive, scripts, nonce };
}

describe("Content-Security-Policy", () => {
  afterEach(() => {
    postHogKey("");
  });

  it("allows our own scripts, this response's inline ones and Turnstile on creator hosts", async () => {
    postHogKey("phc_test");
    const host = await creatorHost();
    for (const path of ["/", "/report", "/r/unknown"]) {
      const { scripts, nonce, directive } = await page(`${host}${path}`);
      expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(scripts).toEqual(["'self'", `'nonce-${nonce}'`, TURNSTILE]);
      expect(directive("frame-src")).toEqual([TURNSTILE]);
      expect(directive("object-src")).toEqual(["'none'"]);
      expect(directive("base-uri")).toEqual(["'none'"]);
      expect(directive("frame-ancestors")).toEqual(["'none'"]);
    }
  });

  it("allows PostHog on the dashboard and marketing site only while it is on", async () => {
    for (const url of ["http://localhost/", "http://app.localhost/login"]) {
      postHogKey("");
      const off = await page(url);
      expect(off.scripts).toEqual(["'self'", `'nonce-${off.nonce}'`]);
      postHogKey("phc_test");
      const on = await page(url);
      expect(on.scripts).toEqual([
        "'self'",
        `'nonce-${on.nonce}'`,
        "https://us-assets.i.posthog.com",
      ]);
      expect(on.directive("worker-src")).toEqual(["'self'", "blob:"]);
    }
  });

  it("puts a new nonce on every inline script of each page", async () => {
    const host = await creatorHost();
    const seen = new Set<string>();
    for (const url of [`${host}/`, `${host}/`, "http://localhost/", "http://app.localhost/login"]) {
      const { html, nonce } = await page(url);
      const inline = [...html.matchAll(/<script\b([^>]*)>/g)].filter(
        // Structured data (#172) is a data block: browsers never run it, so CSP does not cover it.
        ([, a]) => !a.includes("src=") && !a.includes('type="application/ld+json"'),
      );
      expect(inline.length).toBeGreaterThan(0);
      for (const [, attributes] of inline) expect(attributes).toContain(`nonce="${nonce}"`);
      seen.add(nonce);
    }
    expect(seen.size).toBe(4);
  });
});

describe("HTTPS", () => {
  const production = { ROOT_DOMAIN: "zippitry.test", HSTS: "max-age=31536000; includeSubDomains" };

  it("redirects http to https off localhost, before anything else", async () => {
    for (const host of ["zippitry.test", "app.zippitry.test", "shara.zippitry.test"]) {
      const res = await visit(`http://${host}/r/a?s=x`, production);
      expect(res.status).toBe(308);
      expect(res.headers.get("Location")).toBe(`https://${host}/r/a?s=x`);
    }
  });

  it("keeps search engines out unless SEARCH_INDEXING is set", async () => {
    const off = await visit("http://localhost/", {});
    expect(off.headers.get("X-Robots-Tag")).toBe("noindex");
    const on = await visit("http://localhost/", { SEARCH_INDEXING: "on" });
    expect(on.headers.has("X-Robots-Tag")).toBe(false);
  });

  it("sends HSTS only where the var is set", async () => {
    const secure = await visit("https://zippitry.test/nope", production);
    expect(secure.headers.get("Strict-Transport-Security")).toBe(production.HSTS);
    const local = await exports.default.fetch("http://localhost/");
    expect(local.status).toBe(200);
    expect(local.headers.has("Strict-Transport-Security")).toBe(false);
  });
});
