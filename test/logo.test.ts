import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/client";
import { users } from "~/server/db/schema";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";

const html = async (url: string) => (await exports.default.fetch(url)).text();
const LOGO = '<svg viewBox="14 4 248 90" role="img" aria-label="Zippitry"';

describe("logo", () => {
  it("is the marketing homepage's heading", async () => {
    expect(await html("http://localhost/")).toMatch(new RegExp(`<h1[^>]*>${LOGO}[^]*?</h1>`));
  });

  it("is on the sign-in page", async () => {
    expect(await html("http://app.localhost/login")).toContain(LOGO);
  });

  it("is on the dashboard home, above its heading", async () => {
    const db = getDb(env.DB);
    const [user] = await db.insert(users).values({ name: "Creator" }).returning();
    await createTenant(
      { db, kv: env.KV },
      { ownerUserId: user.id, handle: "logo-test", displayName: "C" },
    );
    const cookie = (await startSession(db, user.id)).split(";")[0];
    const res = await exports.default.fetch("http://app.localhost/", {
      headers: { Cookie: cookie },
      redirect: "manual",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(new RegExp(`${LOGO}[^]*<h1[^>]*>Dashboard</h1>`));
  });
});

describe("tab icons", () => {
  it("are linked on every kind of host, and the files exist", async () => {
    const files = Object.keys(import.meta.glob("/public/*"));
    for (const host of ["localhost", "app.localhost", "nobody.localhost"]) {
      const page = await html(`http://${host}/login`);
      for (const name of ["favicon.ico", "favicon.svg", "apple-touch-icon.png"]) {
        expect(page).toContain(`href="/${name}"`);
        expect(files).toContain(`/public/${name}`);
      }
    }
  });
});
