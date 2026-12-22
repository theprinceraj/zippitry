import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { marketingUrls } from "~/lib/site";
import { getDb } from "~/server/db/client";
import { users } from "~/server/db/schema";
import { createTenant } from "~/server/repo/tenants";

const html = async (url: string) => (await exports.default.fetch(url)).text();
// Every <a> with that text, by its href.
const hrefs = (page: string, text: string) =>
  [...page.matchAll(new RegExp(`<a href="([^"]*)"[^>]*>${text}</a>`, "g"))].map((m) => m[1]);

describe("marketingUrls", () => {
  it("builds both from the root domain", () => {
    expect(marketingUrls("https://example.com/terms?a=1", "example.com")).toEqual({
      host: "example.com",
      home: "https://example.com/",
      signIn: "https://app.example.com/login",
    });
  });

  it("leaves a preview host for the root domain", () => {
    expect(marketingUrls("https://pr-6.acme.workers.dev/", "example.com.")).toEqual({
      host: "example.com",
      home: "https://example.com/",
      signIn: "https://app.example.com/login",
    });
  });
});

describe("marketing homepage", () => {
  it("links sign-up and sign-in to app.<root>, keeping the port", async () => {
    const page = await html("http://localhost:5173/");
    const signIn = "http://app.localhost:5173/login";
    expect(hrefs(page, "Create your page")).toEqual([signIn, signIn]);
    expect(hrefs(page, "Sign in")).toEqual([signIn]);
    expect(page).toMatch(/<h1[^>]*>.*Give it away\..*Get the follow\..*<\/h1>/);
  });

  it("links to the root's sign-in page from a preview host", async () => {
    const page = await html("http://pr-6.example.test/");
    expect(hrefs(page, "Create your page")[0]).toBe("http://app.localhost/login");
    expect(page).toContain('<link rel="canonical" href="http://localhost/"/>');
  });

  it("says that follows, likes and emails are not checked", async () => {
    const page = await html("http://localhost/");
    expect(page).toContain("Follows, subscribes and likes are on trust.");
    expect(page).toContain("Nobody checks that they followed or liked.");
    expect(page).toContain("Email addresses are not checked either.");
    expect(page).not.toMatch(/verified|verifies|guarantee/i);
  });

  it("has a description and share tags", async () => {
    const page = await html("http://localhost:5173/");
    for (const tag of [
      '<meta name="description" content="Put your prompts,',
      '<meta property="og:title" content="Give it away. Get the follow."/>',
      '<meta property="og:description" content="Put your prompts,',
      '<meta property="og:url" content="http://localhost:5173/"/>',
      '<meta name="twitter:card" content="summary"/>',
      '<meta name="twitter:title" content="Give it away. Get the follow."/>',
      '<meta name="twitter:description" content="Put your prompts,',
      '<link rel="canonical" href="http://localhost:5173/"/>',
    ]) {
      expect(page).toContain(tag);
    }
  });
});

describe("error pages", () => {
  it("link to this host's home from an unknown page", async () => {
    for (const host of ["localhost", "app.localhost"]) {
      const page = await html(`http://${host}/no-such-page`);
      expect(page).toContain("The requested page could not be found.");
      expect(hrefs(page, "Go to the home page")).toEqual(["/"]);
    }
  });

  it("link to Zippitry when this host's home is what failed", async () => {
    const page = await html("http://nobody.localhost:5173/");
    expect(page).toContain("Page not found");
    expect(hrefs(page, "Go to Zippitry")).toEqual(["http://localhost:5173/"]);
  });

  it("link to Zippitry from every page of a suspended creator", async () => {
    const [user] = await getDb(env.DB).insert(users).values({ name: "Creator" }).returning();
    await createTenant(
      { db: getDb(env.DB), kv: env.KV },
      { ownerUserId: user.id, handle: "gone-now", displayName: "C", status: "suspended" },
    );
    const res = await exports.default.fetch("http://gone-now.localhost/r/anything");
    expect(res.status).toBe(451);
    const page = await res.text();
    expect(page).toContain("This page is unavailable.");
    expect(hrefs(page, "Go to Zippitry")).toEqual(["http://localhost/"]);
  });
});
