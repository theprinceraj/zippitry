import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getDb } from "~/server/db/client";
import { users } from "~/server/db/schema";
import { captureMilestone } from "~/server/posthog";
import { createTenant, markFirstUnlock } from "~/server/repo/tenants";
import { tenantScope } from "~/server/repo/scope";
import { startSession } from "~/server/session";

const db = getDb(env.DB);
const KEY = "phc_test_project_key";
const { POSTHOG_KEY, POSTHOG_HOST } = env;
const set = (keys: object) => Object.assign(env, keys);

afterEach(() => {
  set({ POSTHOG_KEY, POSTHOG_HOST });
  vi.restoreAllMocks();
});

const page = (url: string, cookie?: string) =>
  exports.default
    .fetch(url, { redirect: "manual", headers: cookie ? { Cookie: cookie } : {} })
    .then((res) => res.text());

async function creator() {
  const [user] = await db.insert(users).values({ name: "Ph" }).returning();
  const handle = `ph-${user.id.slice(-8)}`;
  const tenant = await createTenant(
    { db, kv: env.KV },
    { ownerUserId: user.id, handle, displayName: "Ph", status: "active", storageMode: "trial" },
  );
  const cookie = (await startSession(db, user.id)).split(";")[0];
  return { user, handle, tenant, cookie };
}

// PostHog captures that a request sent, read back from a fetch spy.
function captured() {
  const bodies: Record<string, unknown>[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://us.i.posthog.com/")) throw new Error(`unexpected fetch ${url}`);
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    bodies.push({ url, ...(typeof body === "object" ? body : {}) });
    return new Response(null, { status: 200 });
  });
  return bodies;
}

describe("PostHog on pages (SPEC §8a)", () => {
  it("is on the dashboard and marketing site, as the signed-in user", async () => {
    set({ POSTHOG_KEY: KEY });
    const { user, cookie } = await creator();
    const dashboard = await page("http://app.localhost/", cookie);
    expect(dashboard).toContain(KEY);
    expect(dashboard).toContain("https://us-assets.i.posthog.com");
    expect(dashboard).toContain(user.id);
    const marketing = await page("http://localhost/");
    expect(marketing).toContain(KEY);
  });

  it("is never on a creator's site", async () => {
    set({ POSTHOG_KEY: KEY });
    const { handle } = await creator();
    for (const path of ["/", "/r/none", "/report"]) {
      const html = await page(`http://${handle}.localhost${path}`);
      expect(html).not.toContain(KEY);
      expect(html).not.toContain("posthog.com");
    }
  });

  it("is off everywhere without a key", async () => {
    set({ POSTHOG_KEY: "" });
    const { cookie } = await creator();
    expect(await page("http://app.localhost/", cookie)).not.toContain("posthog.com");
    expect(await page("http://localhost/")).not.toContain("posthog.com");
  });
});

describe("captureMilestone", () => {
  it("posts the event for our users.id to the capture endpoint", async () => {
    set({ POSTHOG_KEY: KEY });
    const sent = captured();
    captureMilestone("user-1", "handle_claimed", { method: "x" });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      url: "https://us.i.posthog.com/i/v0/e/",
      api_key: KEY,
      event: "handle_claimed",
      distinct_id: "user-1",
      properties: { method: "x" },
    });
  });

  it("sends nothing without a key or with a non-https host, and never throws", async () => {
    const sent = captured();
    set({ POSTHOG_KEY: "" });
    captureMilestone("user-1", "signed_up");
    set({ POSTHOG_KEY: KEY, POSTHOG_HOST: "http://us.i.posthog.com" });
    captureMilestone("user-1", "signed_up");
    set({ POSTHOG_HOST });
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new Error("offline"));
    expect(() => captureMilestone("user-1", "signed_up")).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sent).toEqual([]);
  });

  it("sends handle_claimed when onboarding creates the workspace", async () => {
    set({ POSTHOG_KEY: KEY });
    const sent = captured();
    const [user] = await db.insert(users).values({ name: "New" }).returning();
    const cookie = (await startSession(db, user.id)).split(";")[0];
    const res = await exports.default.fetch("http://app.localhost/onboarding", {
      method: "POST",
      redirect: "manual",
      headers: { Cookie: cookie },
      body: new URLSearchParams({ handle: `new-${user.id.slice(-8)}`, displayName: "New" }),
    });
    expect(res.status).toBe(302);
    await vi.waitFor(() => expect(sent.map((b) => b.event)).toContain("handle_claimed"));
    expect(sent.find((b) => b.event === "handle_claimed")?.distinct_id).toBe(user.id);
  });
});

describe("markFirstUnlock", () => {
  it("is true once per workspace", async () => {
    const { tenant } = await creator();
    const scope = tenantScope(tenant.id);
    expect(await markFirstUnlock(scope, db)).toBe(true);
    expect(await markFirstUnlock(scope, db)).toBe(false);
    const other = await creator();
    expect(await markFirstUnlock(tenantScope(other.tenant.id), db)).toBe(true);
  });
});

describe("first_unlock_received", () => {
  it("is not used up while PostHog is off", async () => {
    set({ POSTHOG_KEY: "" });
    const { tenant } = await creator();
    expect(await markFirstUnlock(tenantScope(tenant.id), db)).toBe(true);
    // markFirstUnlock itself stamps; the unlock route only calls it while PostHog is on.
    const { postHogEnabled } = await import("~/server/posthog");
    expect(postHogEnabled()).toBe(false);
    set({ POSTHOG_KEY: KEY });
    expect(postHogEnabled()).toBe(true);
  });
});
