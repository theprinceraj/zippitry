import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { parsePostUrl } from "~/lib/post-url";
import { getDb } from "~/server/db/client";
import { resources, users } from "~/server/db/schema";
import { addResourcePost } from "~/server/repo/resource-posts";
import { createResource, setResourceStatus, updateResource } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant, updateTenant } from "~/server/repo/tenants";

import { withoutNonce } from "./without-nonce";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const X_POST = "https://x.com/maker/status/1234567890";
const UNKNOWN_POST = "https://x.com/maker/status/999";
const NO_MATCH = "find a resource for that post.";
const SCRIPT_HOST = "challenges.cloudflare.com";

// Each workspace's visitor has its own address, so the rate limit never joins two tests.
let visitors = 0;
async function creator() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `m-${user.id.slice(-12)}`;
  const tenant = await createTenant(ctx, { ownerUserId: user.id, handle, displayName: "Name" });
  return { handle, scope: tenantScope(tenant.id), ip: `198.51.100.${++visitors}` };
}
type Creator = Awaited<ReturnType<typeof creator>>;

async function resource(
  { scope }: Creator,
  title: string,
  opts: { post?: string; publish?: boolean; featured?: boolean; sort?: number } = {},
) {
  const { post, publish = true, featured = false, sort = 0 } = opts;
  const row = await createResource(scope, db, { title });
  await updateResource(scope, db, row.id, { featured, sort });
  if (post) await addResourcePost(scope, db, row.id, parsePostUrl(post)!);
  if (publish) await setResourceStatus(scope, db, row.id, "published");
  return row;
}

type Post = { path?: string; origin?: string | null; token?: string; ip?: string };
function paste({ handle, ip: ownIp }: Creator, url: string, opts: Post = {}) {
  const host = `http://${handle}.localhost`;
  const { path = "/?index", origin = host, token = "token", ip = ownIp } = opts;
  const body = new FormData();
  body.append("url", url);
  if (token) body.append("cf-turnstile-response", token);
  const headers = new Headers({ "CF-Connecting-IP": ip });
  if (origin) headers.set("Origin", origin);
  return exports.default.fetch(`${host}${path}`, {
    method: "POST",
    body,
    headers,
    redirect: "manual",
  });
}

// Answers siteverify; anything else fails the test. Returns the tokens it saw.
function mockSiteverify({ handle }: Creator, answer: object = {}) {
  const tokens: (string | null)[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    expect(request.url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    tokens.push(new URLSearchParams(await request.text()).get("response"));
    const pass = { success: true, hostname: `${handle}.localhost`, action: "post-match" };
    return Response.json({ ...pass, ...answer });
  });
  return tokens;
}
afterEach(() => {
  vi.restoreAllMocks();
});

// The answer's message, as the page shows it.
async function alertOf(res: Response, status: number) {
  expect(res.status).toBe(status);
  expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  expect(res.headers.get("Vary")).toContain("Cookie");
  const alert = /<p role="alert"[^>]*>(.*?)<\/p>/s.exec(await res.text())?.[1];
  expect(alert).toBeDefined();
  return alert!;
}

const profile = async ({ handle }: Creator, headers: HeadersInit = {}) => {
  const res = await exports.default.fetch(`http://${handle}.localhost/`, { headers });
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
  return res.text();
};

describe("the paste box on the profile", () => {
  it("shows a labelled field, a button that waits and a no-JS note, without the script", async () => {
    const c = await creator();
    await resource(c, "Guide");
    const html = await profile(c);
    const id = /<label for="([^"]+)"[^>]*>Paste the post link</.exec(html)?.[1];
    expect(html).toMatch(new RegExp(`<input[^>]*id="${id}"[^>]*name="url"`));
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Find resource</);
    expect(html).toMatch(/<noscript>.*This box needs JavaScript/);
    expect(html).not.toContain(SCRIPT_HOST);
    const other = await profile(c, { "CF-Connecting-IP": "192.0.2.9", Cookie: "zp_u=x" });
    expect(withoutNonce(other)).toBe(withoutNonce(html));
  });

  it("is hidden when nothing is published", async () => {
    const c = await creator();
    await resource(c, "Guide", { publish: false });
    expect(await profile(c)).not.toContain("Paste the post link");
  });

  it("is hidden without the Turnstile keys", async () => {
    const c = await creator();
    await resource(c, "Guide");
    const siteKey = env.TURNSTILE_SITE_KEY;
    Object.assign(env, { TURNSTILE_SITE_KEY: "" });
    try {
      expect(await profile(c)).not.toContain("Paste the post link");
    } finally {
      Object.assign(env, { TURNSTILE_SITE_KEY: siteKey });
    }
  });
});

describe("pasting a post link", () => {
  it("goes to the post's resource, whatever the link's shape", async () => {
    const c = await creator();
    await resource(c, "Other");
    await resource(c, "Guide", { post: X_POST });
    const tokens = mockSiteverify(c);
    for (const url of [X_POST, " https://twitter.com/i/status/1234567890?s=20 "]) {
      const res = await paste(c, url);
      expect(res.status).toBe(303);
      expect(res.headers.get("Location")).toBe("/r/guide?p=x.1234567890");
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    }
    expect(tokens).toEqual(["token", "token"]);
  });

  it("never matches another workspace's post", async () => {
    const mine = await creator();
    const other = await creator();
    await resource(mine, "Mine");
    await resource(other, "Theirs", { post: X_POST });
    mockSiteverify(mine);
    const alert = await alertOf(await paste(mine, X_POST), 404);
    expect(alert).toContain(NO_MATCH);
    expect(alert).toContain('href="/r/mine"');
    expect(alert).not.toContain("Theirs");
  });

  it("answers a draft's or suspended resource's post exactly like an unknown one", async () => {
    const c = await creator();
    await resource(c, "Open");
    const hidden = await resource(c, "Hidden", { post: X_POST, publish: false, featured: true });
    mockSiteverify(c);
    const unknown = await (await paste(c, UNKNOWN_POST)).text();
    expect(unknown).toContain(NO_MATCH);
    for (const status of ["draft", "suspended"] as const) {
      await db.update(resources).set({ status }).where(eq(resources.id, hidden.id));
      const res = await paste(c, X_POST);
      expect(res.status).toBe(404);
      expect(withoutNonce(await res.text())).toBe(withoutNonce(unknown));
    }
  });

  it("suggests the first featured resource, else the first one, else nothing", async () => {
    const c = await creator();
    mockSiteverify(c);
    // Through .data: without a published resource the page has no box to show the message in.
    const none = await paste(c, UNKNOWN_POST, { path: "/_.data?index" });
    expect(none.status).toBe(404);
    expect(none.headers.get("Cache-Control")).toBe("private, no-store");
    const text = await none.text();
    expect(text).toContain(NO_MATCH);
    expect(text).not.toContain("/r/");

    await resource(c, "Second", { sort: 2 });
    await resource(c, "First <b>", { sort: 1 });
    const first = await alertOf(await paste(c, UNKNOWN_POST), 404);
    expect(first).toMatch(/href="\/r\/first-b"[^>]*>First &lt;b&gt;</);

    await resource(c, "Featured Late", { sort: 9, featured: true });
    await resource(c, "Featured Early", { sort: 8, featured: true });
    await resource(c, "Featured Draft", { featured: true, publish: false });
    expect(await alertOf(await paste(c, UNKNOWN_POST), 404)).toContain('href="/r/featured-early"');
  });

  it("refuses links it cannot read before the bot check, without echoing them", async () => {
    const c = await creator();
    await resource(c, "Guide");
    const tokens = mockSiteverify(c);
    for (const url of [
      "",
      "https://vm.tiktok.com/ZMabcdef/",
      "https://example.com/a/status/1",
      "x.com/maker/status/1",
      `"><img src=x onerror=alert(1)>`,
    ]) {
      const res = await paste(c, url);
      const html = await res.clone().text();
      expect(await alertOf(res, 400)).toContain("Short links (like vm.tiktok.com)");
      expect(html).not.toContain("onerror");
      expect(html).not.toContain("ZMabcdef");
    }
    expect(tokens).toEqual([]);
  });

  it("refuses a body that is not a form", async () => {
    const c = await creator();
    await resource(c, "Guide");
    const origin = `http://${c.handle}.localhost`;
    const res = await exports.default.fetch(`${origin}/?index`, {
      method: "POST",
      body: "{}",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        "CF-Connecting-IP": c.ip,
      },
    });
    expect(await alertOf(res, 400)).toContain("not a post link");
  });

  it("looks nothing up unless Turnstile passes for this box", async () => {
    const c = await creator();
    await resource(c, "Guide", { post: X_POST });
    const tokens = mockSiteverify(c);
    expect(await alertOf(await paste(c, X_POST, { token: "" }), 400)).toContain("bot check failed");
    expect(tokens).toEqual([]);
    mockSiteverify(c, { action: "email-gate" });
    expect(await alertOf(await paste(c, X_POST), 400)).toContain("bot check failed");
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockSiteverify(c, { success: false, "error-codes": ["internal-error"] });
    expect(await alertOf(await paste(c, X_POST), 503)).toContain("could not run");
  });

  it("limits tries per workspace and network, before anything else is checked", async () => {
    const c = await creator();
    const other = await creator();
    await resource(c, "Guide", { post: X_POST });
    await resource(other, "Guide");
    const tokens = mockSiteverify(c);
    for (let i = 0; i < 10; i++) expect((await paste(c, "nope")).status).toBe(400);
    expect(await alertOf(await paste(c, X_POST), 429)).toContain("Too many tries.");
    expect(tokens).toEqual([]);
    expect((await paste(other, "nope", { ip: c.ip })).status).toBe(400);
    expect((await paste(c, X_POST, { ip: "203.0.113.77" })).status).toBe(303);
  });

  it("needs the page's own Origin", async () => {
    const c = await creator();
    await resource(c, "Guide", { post: X_POST });
    const tokens = mockSiteverify(c);
    for (const origin of [null, "http://app.localhost", "https://evil.example"]) {
      expect((await paste(c, X_POST, { origin })).status).toBe(403);
    }
    expect(tokens).toEqual([]);
  });

  it("is closed while the workspace is suspended", async () => {
    const c = await creator();
    await resource(c, "Guide", { post: X_POST });
    await updateTenant(c.scope, ctx, { status: "suspended" });
    expect((await paste(c, X_POST)).status).toBe(451);
  });
});
