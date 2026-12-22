import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { comparePath, compareTitle, TOOLS } from "~/lib/comparisons";
import { getDb } from "~/server/db/client";
import { users } from "~/server/db/schema";
import { createTenant } from "~/server/repo/tenants";

const get = (url: string) => exports.default.fetch(url, { redirect: "manual" });
const html = async (path: string) => (await get(`http://localhost${path}`)).text();
const paths = ["/compare", ...TOOLS.map((t) => comparePath(t.slug))];

describe("comparison pages", () => {
  it("shows every tool side by side, linked to its own page", async () => {
    const page = await html("/compare");
    for (const tool of TOOLS) {
      expect(page).toContain(`>${tool.name}</th>`);
      expect(page).toContain(`href="${comparePath(tool.slug)}"`);
    }
    expect(page).toContain("yourname.localhost. No custom domains.");
    expect(page).toContain("22 December 2026");
  });

  it.each(TOOLS)("compares $name, with sources, date and tags", async (tool) => {
    const path = comparePath(tool.slug);
    const page = await html(path);
    expect(page).toContain(`>${compareTitle(tool)}</h1>`);
    for (const source of Object.values(tool.facts).flatMap((f) => f.sources))
      expect(page).toContain(`href="${source}"`);
    expect(page).toContain("22 December 2026");
    expect(page).toMatch(/is the better choice<\/h2>/);
    expect(page).toContain(`<link rel="canonical" href="http://localhost${path}"/>`);
  });

  it("cites only the tool's own site", () => {
    const hosts: Record<string, string> = {
      linktree: "linktr.ee",
      beacons: "beacons.ai",
      "stan-store": "stan.store",
      gumroad: "gumroad.com",
    };
    for (const { slug, facts } of TOOLS) {
      for (const source of Object.values(facts).flatMap((f) => f.sources)) {
        expect(`.${new URL(source).hostname}`.endsWith(`.${hosts[slug]}`)).toBe(true);
      }
    }
  });

  it.each(paths)("has breadcrumbs from the homepage in %s", async (path) => {
    const page = await html(path);
    expect(page).toContain('"@type":"BreadcrumbList"');
    expect(page).toContain('"position":1,"name":"Home","item":"http://localhost/"');
    expect(page).toContain(`"item":"http://localhost${path}"`);
  });

  // Owner's rule (#172): silent on whether social gates are checked, never the opposite.
  it.each(paths)("makes no claim of checks in %s", async (path) => {
    expect(await html(path)).not.toMatch(/verif|guarantee|confirmed|we check|tiktok/i);
  });

  it("is in the sitemap, llms.txt and the homepage footer", async () => {
    const [sitemap, llms, home] = await Promise.all(["/sitemap.xml", "/llms.txt", "/"].map(html));
    for (const path of paths) {
      expect(sitemap).toContain(`<loc>http://localhost${path}</loc>`);
      expect(llms).toContain(`(http://localhost${path})`);
    }
    expect(home).toContain('href="/compare"');
  });

  it("answers 404 for an unknown tool and on every other host", async () => {
    expect((await get("http://localhost/compare/nothing")).status).toBe(404);
    const db = getDb(env.DB);
    const [user] = await db.insert(users).values({ name: "Creator" }).returning();
    await createTenant(
      { db, kv: env.KV },
      { ownerUserId: user.id, handle: "compare-test", displayName: "C" },
    );
    expect((await get("http://compare-test.localhost/")).status).toBe(200);
    for (const host of ["app.localhost", "compare-test.localhost"]) {
      for (const path of paths) {
        expect([host, path, (await get(`http://${host}${path}`)).status]).toEqual([
          host,
          path,
          404,
        ]);
      }
    }
  });
});
