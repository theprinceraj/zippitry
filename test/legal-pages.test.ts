import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/client";
import { users } from "~/server/db/schema";
import { createTenant } from "~/server/repo/tenants";

const db = getDb(env.DB);
const fetchPage = (url: string) => exports.default.fetch(url, { redirect: "manual" });

const pages = [
  { path: "/privacy", heading: "Privacy policy" },
  { path: "/terms", heading: "Terms of service" },
];

describe("/privacy and /terms", () => {
  for (const { path, heading } of pages) {
    it(`serves ${path} on the apex`, async () => {
      const res = await fetchPage(`http://localhost${path}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain(`<h1 class="text-2xl font-semibold">${heading}</h1>`);
      expect(html).toContain("22 December 2026");
      expect(html).toContain("profile.princeraj@gmail.com");
    });

    it(`answers ${path} with 404 on app.<root>`, async () => {
      const res = await fetchPage(`http://app.localhost${path}`);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain(heading);
    });

    it(`answers ${path} with 404 on an active creator's host`, async () => {
      const [user] = await db.insert(users).values({ name: "Creator" }).returning();
      const handle = `l-${user.id.slice(-12)}`;
      await createTenant({ db, kv: env.KV }, { ownerUserId: user.id, handle, displayName: "C" });
      expect((await fetchPage(`http://${handle}.localhost/`)).status).toBe(200);
      const res = await fetchPage(`http://${handle}.localhost${path}`);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain(heading);
    });
  }

  it("links both pages from the apex home page", async () => {
    const html = await (await fetchPage("http://localhost/")).text();
    expect(html).toContain('href="/privacy"');
    expect(html).toContain('href="/terms"');
  });
});
