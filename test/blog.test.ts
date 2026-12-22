import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

import { ARTICLES, articlePath } from "~/lib/articles";
import { getDb } from "~/server/db/client";
import { users } from "~/server/db/schema";
import { createTenant } from "~/server/repo/tenants";

const get = (url: string) => exports.default.fetch(url, { redirect: "manual" });
const jsonLd = (page: string): unknown => {
  const script = page.match(/<script type="application\/ld\+json"[^>]*>(.*?)<\/script>/s);
  return JSON.parse(script?.[1] ?? "null");
};

const articlePaths = ARTICLES.map((a) => articlePath(a.slug));
const files = ["/robots.txt", "/sitemap.xml", "/llms.txt"];

describe("blog", () => {
  it("lists every article, newest first, and is linked from the homepage", async () => {
    const page = await (await get("http://localhost/blog")).text();
    for (const path of articlePaths) expect(page).toContain(`href="${path}"`);
    const days = ARTICLES.map((a) => a.published);
    expect(days.every((day, i) => i === 0 || days[i - 1] >= day)).toBe(true);
    expect(await (await get("http://localhost/")).text()).toContain('href="/blog"');
  });

  it.each(ARTICLES)("serves $slug with its author, date and tags", async (article) => {
    const url = `http://localhost:5173${articlePath(article.slug)}`;
    const res = await get(url);
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain(`>${article.title}</h1>`);
    expect(page).toContain("Prince Raj");
    expect(page).toContain('href="https://www.linkedin.com/in/theprinceraj/"');
    expect(page).toContain('href="https://x.com/theprinceraj"');
    expect(page).toContain(`dateTime="${article.updated ?? article.published}"`);
    expect(page).toContain(`<link rel="canonical" href="${url}"/>`);
    expect(page).toContain(`<meta property="og:url" content="${url}"/>`);
    expect(jsonLd(page)).toMatchObject({
      "@type": "BlogPosting",
      headline: article.title,
      datePublished: article.published,
      author: { name: "Prince Raj" },
      publisher: { name: "Zippitry" },
      url,
    });
  });

  it("gives a page one canonical URL, whatever the case or trailing slash", async () => {
    const page = await (await get("http://localhost/Blog/")).text();
    expect(page).toContain('<link rel="canonical" href="http://localhost/blog"/>');
  });

  // Owner's rule (#172): silent on whether social gates are checked, never the opposite.
  it.each(["/blog", ...articlePaths, "/llms.txt"])(
    "makes no claim of checks in %s",
    async (path) => {
      const page = await (await get(`http://localhost${path}`)).text();
      expect(page).not.toMatch(/verif|guarantee|confirmed|we check|tiktok/i);
    },
  );
});

describe("crawler files", () => {
  it("robots.txt allows everyone and names the sitemap", async () => {
    const res = await get("http://localhost:5173/robots.txt");
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    const text = await res.text();
    expect(text).toContain("User-agent: *\nAllow: /\n");
    expect(text).toContain("Sitemap: http://localhost:5173/sitemap.xml");
  });

  it("sitemap.xml lists pages that all exist", async () => {
    const res = await get("http://localhost/sitemap.xml");
    expect(res.headers.get("Content-Type")).toBe("application/xml; charset=utf-8");
    const urls = [...(await res.text()).matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1]);
    const paths = urls.map((url) => new URL(url).pathname);
    expect(paths).toEqual(expect.arrayContaining(["/", "/blog", "/privacy", ...articlePaths]));
    for (const url of urls) expect([url, (await get(url)).status]).toEqual([url, 200]);
  });

  it("llms.txt describes Zippitry and links every article", async () => {
    const text = await (await get("http://localhost/llms.txt")).text();
    expect(text).toMatch(/^# Zippitry\n\n> /);
    expect(text).toContain("free forever");
    for (const path of articlePaths) expect(text).toContain(`(http://localhost${path})`);
  });

  it("the homepage describes the product, at price 0", async () => {
    expect(jsonLd(await (await get("http://localhost/")).text())).toMatchObject({
      "@graph": [
        { "@type": "Organization", url: "http://localhost/" },
        { "@type": "WebSite" },
        { "@type": "SoftwareApplication", offers: { price: "0" } },
      ],
    });
  });
});

describe("other hosts", () => {
  beforeAll(async () => {
    const db = getDb(env.DB);
    const [user] = await db.insert(users).values({ name: "Creator" }).returning();
    await createTenant(
      { db, kv: env.KV },
      { ownerUserId: user.id, handle: "blog-test", displayName: "C" },
    );
  });

  it.each(["/blog", ...articlePaths, ...files])("answer %s with 404", async (path) => {
    expect((await get("http://blog-test.localhost/")).status).toBe(200);
    for (const host of ["app.localhost", "blog-test.localhost"]) {
      expect([host, (await get(`http://${host}${path}`)).status]).toEqual([host, 404]);
    }
  });
});
