import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parsePostUrl } from "~/lib/post-url";
import { sendVisitorEvent } from "~/lib/visitor-event";
import { getDb } from "~/server/db/client";
import { files, type Gate, users } from "~/server/db/schema";
import { addResourcePost } from "~/server/repo/resource-posts";
import {
  createResource,
  setResourceBlocks,
  setResourceStatus,
  updateResource,
} from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant, updateTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";
import { unlockCookie } from "~/server/unlock";

import { withoutNonce } from "./without-nonce";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const { EVENTS } = env;
const POST = "https://www.instagram.com/reel/Cabc_-123/";
const SECRET = "SECRET-only-after-unlock";
const FOLLOW: Gate = { type: "follow", platform: "youtube", channelId: `UC${"a".repeat(22)}` };

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15";
const IN_APP = [
  `${IPHONE} (KHTML, like Gecko) Mobile/15E148 Instagram 385.0.0.31.75 (iPhone15,2; iOS 18_5)`,
  `${IPHONE} (KHTML, like Gecko) Mobile/22F76 Twitter for iPhone/11.5`,
  `${IPHONE} (KHTML, like Gecko) Mobile/22F76 musical_ly_39.8.0 BytedanceWebview/d8a21c6`,
];

let points: AnalyticsEngineDataPoint[] = [];
beforeEach(() => {
  points = [];
  Object.assign(env, {
    EVENTS: { writeDataPoint: (p: AnalyticsEngineDataPoint) => points.push(p) },
  });
});
afterEach(() => {
  Object.assign(env, { EVENTS });
  vi.restoreAllMocks();
});
// The blobs written since the last call.
const written = () => points.splice(0).map((point) => point.blobs);

let visitors = 0;
async function setup(gates: Gate[] = [{ type: "email" }, FOLLOW, { type: "email" }]) {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `s-${user.id.slice(-12)}`;
  const tenant = await createTenant(ctx, { ownerUserId: user.id, handle, displayName: "Name" });
  const scope = tenantScope(tenant.id);
  const row = await createResource(scope, db, { title: "Guide" });
  await setResourceBlocks(
    scope,
    db,
    row.id,
    [
      { id: "a", type: "prompt", props: { gated: true, text: SECRET }, children: [] },
      { id: "b", type: "fileList", props: { gated: false }, children: [] },
    ],
    1,
  );
  await updateResource(scope, db, row.id, { gates });
  await setResourceStatus(scope, db, row.id, "published");
  await addResourcePost(scope, db, row.id, parsePostUrl(POST)!);
  const [file] = await db
    .insert(files)
    .values({
      tenantId: tenant.id,
      resourceId: row.id,
      location: "trial",
      objectKey: `tenants/${tenant.id}/files/${row.id}/a.pdf`,
      name: "a.pdf",
      size: 10,
      mime: "application/pdf",
      kind: "file",
      status: "ready",
    })
    .returning();
  return {
    scope,
    userId: user.id,
    tenantId: tenant.id,
    id: row.id,
    fileId: file.id,
    origin: `http://${handle}.localhost`,
    hostname: `${handle}.localhost`,
    ip: `198.51.100.${++visitors}`,
  };
}
type Site = Awaited<ReturnType<typeof setup>>;

const get = (url: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
  exports.default.fetch(url, { headers, redirect: "manual", ...init });

function post(site: Site, path: string, fields: Record<string, string>) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  return exports.default.fetch(site.origin + path, {
    method: "POST",
    body,
    headers: {
      Origin: site.origin,
      Referer: `${site.origin}${path}`,
      "CF-Connecting-IP": site.ip,
    },
    redirect: "manual",
  });
}

const mockSiteverify = ({ hostname }: Site, action: string) =>
  vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ success: true, hostname, action }));

const pair = (res: Response) => res.headers.get("Set-Cookie")!.split(";")[0];

describe("a data point", () => {
  it("has the tenant as index and SPEC §8a's blobs, and nothing about the visitor", async () => {
    const site = await setup();
    const res = await get(
      `${site.origin}/r/guide?s=ig&p=ig.Cabc_-123`,
      { "CF-Connecting-IP": "203.0.113.5", "User-Agent": IN_APP[0] },
      { cf: { country: "DE" } },
    );
    expect(res.status).toBe(200);
    expect(points).toEqual([
      {
        indexes: [site.tenantId],
        blobs: ["view", site.id, "ig", "instagram", "Cabc_-123", "DE"],
        doubles: [1],
      },
    ]);
  });

  it("leaves out sources and posts that are not on the list or of the right shape", async () => {
    const site = await setup();
    for (const query of [
      "",
      "?s=someone%40example.org&p=hello",
      "?s=IG&p=ig.a%20b%20c%20d%20e",
      "?s=toString&p=toString.Cabc_-123",
      "?s=&p=x.Cabc_-123",
      "?p=x.12.3",
    ]) {
      expect((await get(`${site.origin}/${query}`)).status).toBe(200);
      expect(written()).toEqual([["view", "", "", "", "", ""]]);
    }
  });

  it("takes the source from a known referrer only when the URL names none", async () => {
    const site = await setup();
    for (const [referer, source] of [
      ["https://t.co/", "x"],
      ["https://l.instagram.com/", "ig"],
      ["https://www.tiktok.com/@a", "tt"],
      ["https://m.youtube.com/watch?v=1", "yt"],
      ["https://notx.com/", ""],
      ["https://x.com.example.org/", ""],
      ["not a url", ""],
    ]) {
      await get(`${site.origin}/`, { Referer: referer });
      expect(written()).toEqual([["view", "", source, "", "", ""]]);
    }
    await get(`${site.origin}/?s=yt`, { Referer: "https://t.co/" });
    expect(written()).toEqual([["view", "", "yt", "", "", ""]]);
  });
});

describe("views", () => {
  it("count visitors in the apps' own browsers", async () => {
    const site = await setup();
    for (const ua of IN_APP) await get(`${site.origin}/`, { "User-Agent": ua });
    expect(written()).toHaveLength(IN_APP.length);
  });

  it("count documents and data loads, for the workspace of the host", async () => {
    const site = await setup();
    const other = await setup();
    await get(`${site.origin}/`);
    await get(`${site.origin}/_.data?s=x`);
    await get(`${other.origin}/r/guide.data?s=x`, { Referer: `${other.origin}/` });
    expect(points.map((p) => [p.indexes, p.blobs?.slice(0, 3)])).toEqual([
      [[site.tenantId], ["view", "", ""]],
      [[site.tenantId], ["view", "", "x"]],
      [[other.tenantId], ["view", other.id, "x"]],
    ]);
  });

  it("leave out bots, HEAD, errors, other hosts and the owner preview", async () => {
    const site = await setup();
    const draft = await createResource(site.scope, db, { title: "Draft" });
    for (const ua of [
      "Twitterbot/1.0",
      "WhatsApp/2.23",
      "Googlebot/2.1",
      "facebookexternalhit/1.1",
    ])
      expect((await get(`${site.origin}/r/guide`, { "User-Agent": ua })).status).toBe(200);
    expect((await get(`${site.origin}/r/guide`, {}, { method: "HEAD" })).status).toBe(200);
    expect((await get(`${site.origin}/`, {}, { method: "HEAD" })).status).toBe(200);
    expect((await get(`${site.origin}/r/${draft.slug}`)).status).toBe(404);
    expect((await get("http://localhost/")).status).toBe(200);
    const Cookie = (await startSession(db, site.userId)).split(";")[0];
    const preview = `http://app.localhost/resources/${site.id}/preview`;
    expect((await get(preview, { Cookie })).status).toBe(200);
    await updateTenant(site.scope, ctx, { status: "suspended" });
    expect((await get(`${site.origin}/r/guide`)).status).toBe(451);
    expect(written()).toEqual([]);
  });

  it("are not repeated when a page reloads its own data, or re-renders for a refused post", async () => {
    const site = await setup();
    await get(`${site.origin}/r/guide.data`, { Referer: `${site.origin}/r/guide?s=x` });
    await get(`${site.origin}/_.data`, { Referer: `${site.origin}/` });
    expect((await post(site, "/r/guide", {})).status).toBe(400);
    const noReferer = await exports.default.fetch(`${site.origin}/r/guide`, {
      method: "POST",
      body: new FormData(),
      headers: { Origin: site.origin },
    });
    expect(noReferer.status).toBe(400);
    expect(written()).toEqual([]);
    // Coming from another of the creator's pages is a view.
    await get(`${site.origin}/`, { Referer: `${site.origin}/r/guide` });
    expect(written()).toHaveLength(1);
  });
});

describe("unlock and email_captured", () => {
  it("are written once, carry the source and post, and pass them on", async () => {
    const site = await setup();
    mockSiteverify(site, "email-gate");
    const path = "/r/guide?s=tt&p=ig.Cabc_-123";
    const fields = { done: "1", email: "visitor@example.org", "cf-turnstile-response": "t" };
    const res = await post(site, `${path}&utm=free+text`, fields);
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(path);
    const rest = [site.id, "tt", "instagram", "Cabc_-123", ""];
    expect(JSON.stringify(points)).not.toContain("example.org");
    expect(written()).toEqual([
      ["email_captured", ...rest],
      ["unlock", ...rest],
    ]);
    // Another browser giving the same email: an unlock, but no new lead.
    await post(site, path, fields);
    expect(written()).toEqual([["unlock", ...rest]]);
    // The page the redirect opens is the same page, so not another view.
    const headers = { Cookie: pair(res), Referer: site.origin + path };
    const html = await (await get(site.origin + path, headers)).text();
    expect(html).toContain(SECRET);
    expect(written()).toEqual([]);
  });

  it("are not written for a refused post or a resource that was already unlocked", async () => {
    const site = await setup([FOLLOW]);
    await post(site, "/r/guide", {});
    const first = await post(site, "/r/guide", { done: "0" });
    expect(written()).toEqual([["unlock", site.id, "", "", "", ""]]);
    const body = new FormData();
    body.append("done", "0");
    const again = await exports.default.fetch(`${site.origin}/r/guide`, {
      method: "POST",
      body,
      headers: { Origin: site.origin, Cookie: pair(first) },
      redirect: "manual",
    });
    expect(again.status).toBe(303);
    expect(written()).toEqual([]);
  });
});

describe("download", () => {
  it("is written when the file is handed out, with the source its link carries", async () => {
    const site = await setup();
    const html = await (await get(`${site.origin}/r/guide?s=x`)).text();
    const href = `/d/${site.fileId}?s=x`;
    expect(html).toContain(`href="${href}"`);
    written();
    expect((await get(site.origin + href)).status).toBe(302);
    expect(written()).toEqual([["download", site.id, "x", "", "", ""]]);
    expect((await get(site.origin + href, {}, { method: "HEAD" })).status).toBe(302);
    const other = await setup();
    expect((await get(other.origin + href)).status).toBe(404);
    expect(written()).toEqual([]);
  });
});

describe("pasting a post link", () => {
  it("writes the match and takes the post to the resource page", async () => {
    const site = await setup();
    mockSiteverify(site, "post-match");
    const fields = { url: POST, "cf-turnstile-response": "t" };
    const res = await post(site, "/?index&s=ig", fields);
    expect(res.headers.get("Location")).toBe("/r/guide?s=ig&p=ig.Cabc_-123");
    expect(written()).toEqual([["match_success", site.id, "ig", "instagram", "Cabc_-123", ""]]);
    await get(site.origin + res.headers.get("Location")!, { Referer: `${site.origin}/?s=ig` });
    expect(written()).toEqual([["view", site.id, "ig", "instagram", "Cabc_-123", ""]]);
  });

  it("writes a miss with its post id, but not a link it cannot read", async () => {
    const site = await setup();
    mockSiteverify(site, "post-match");
    const token = { "cf-turnstile-response": "t" };
    const miss = await post(site, "/?index&s=x", { url: "https://x.com/a/status/99", ...token });
    expect(miss.status).toBe(404);
    expect(await miss.text()).toContain('href="/r/guide?s=x" class="font-medium');
    expect(written()).toEqual([["match_fail", "", "x", "x", "99", ""]]);
    await post(site, "/?index", { url: "my name is visitor", ...token });
    expect(written()).toEqual([]);
  });
});

describe("the URL's source", () => {
  it("is on the page's own links, never on og:url", async () => {
    const site = await setup();
    const profile = await (await get(`${site.origin}/?s=x`)).text();
    expect(profile).toContain('href="/r/guide?s=x"');
    expect(profile).toContain(`property="og:url" content="${site.origin}/"`);
    const res = await get(`${site.origin}/r/guide?s=x`);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    const page = await res.text();
    expect(page).toContain(`property="og:url" content="${site.origin}/r/guide"`);
    expect(page).toContain('href="/?s=x"');
    expect(page).toMatch(/<form[^>]*action="\/r\/guide\?s=x"/);
  });

  it("goes to the report form and back", async () => {
    const site = await setup();
    const page = await (await get(`${site.origin}/r/guide?s=x&p=ig.Cabc_-123`)).text();
    const href = "/report?resource=guide&amp;s=x&amp;p=ig.Cabc_-123";
    expect(page).toContain(`href="${href}"`);
    const report = await (await get(site.origin + href.replaceAll("&amp;", "&"))).text();
    expect(report).toContain('href="/r/guide?s=x&amp;p=ig.Cabc_-123"');
    mockSiteverify(site, "report");
    const fields = { reason: "spam", "cf-turnstile-response": "t" };
    const sent = await post(site, "/report?resource=guide&s=x", fields);
    expect(sent.headers.get("Location")).toBe("/report?sent=1&s=x");
    const thanks = await (await get(`${site.origin}/report?sent=1&s=x`)).text();
    expect(thanks).toContain('href="/?s=x"');
  });

  it("does not come from the referrer: the page is cacheable", async () => {
    const site = await setup();
    const plain = await (await get(`${site.origin}/r/guide`)).text();
    const referred = await get(`${site.origin}/r/guide`, { Referer: "https://t.co/" });
    expect(withoutNonce(await referred.text())).toBe(withoutNonce(plain));
  });
});

const send = (
  site: Site,
  body: unknown,
  { path = "/api/e?s=x", headers = {}, method = "POST" } = {},
) =>
  exports.default.fetch(site.origin + path, {
    method,
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { Origin: site.origin, ...headers },
  });
const status = async (...args: Parameters<typeof send>) => (await send(...args)).status;

describe("POST /api/e", () => {
  const COPY = { event: "prompt_copy", slug: "guide" };
  const CLICK = { event: "gate_step_click", slug: "guide", step: 1 };

  it("writes a copied prompt and an opened step, with the stored gate's platform", async () => {
    const site = await setup();
    for (const body of [COPY, CLICK]) {
      const res = await send(site, body);
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
    expect(points.every((p) => p.indexes?.[0] === site.tenantId)).toBe(true);
    expect(written()).toEqual([
      ["prompt_copy", site.id, "x", "", "", ""],
      ["gate_step_click", site.id, "x", "youtube", "", ""],
    ]);
  });

  it("pairs a step with the matched post only on the post's own platform", async () => {
    const site = await setup();
    await send(site, CLICK, { path: "/api/e?p=ig.Cabc_-123" });
    await send(site, CLICK, { path: "/api/e?p=yt.dQw4w9WgXcQ" });
    expect(written()).toEqual([
      ["gate_step_click", site.id, "", "youtube", "", ""],
      ["gate_step_click", site.id, "", "youtube", "dQw4w9WgXcQ", ""],
    ]);
  });

  it("answers the same 204, writing nothing, when there is nothing to count", async () => {
    const site = await setup();
    const other = await setup();
    const draft = await createResource(site.scope, db, { title: "Draft" });
    const theirs = await createResource(other.scope, db, { title: "Theirs" });
    await setResourceStatus(other.scope, db, theirs.id, "published");
    for (const body of [
      { ...COPY, slug: draft.slug },
      { ...COPY, slug: theirs.slug },
      { ...COPY, slug: "nope" },
      // The email step has no link, and there is no third step.
      { ...CLICK, step: 0 },
      { ...CLICK, step: 2 },
    ]) {
      const res = await send(site, body);
      expect([res.status, await res.text()]).toEqual([204, ""]);
    }
    expect(written()).toEqual([]);
  });

  it("refuses anything but a small, exact event from the page itself", async () => {
    const site = await setup();
    for (const body of [
      "",
      "{",
      "null",
      { event: "unlock", slug: "guide" },
      { ...COPY, text: SECRET },
      { event: "prompt_copy" },
      { ...COPY, slug: 1 },
      { ...CLICK, step: -1 },
      { ...CLICK, step: 0.5 },
    ]) {
      expect(await status(site, body)).toBe(400);
    }
    expect(await status(site, { ...COPY, slug: "a".repeat(600) })).toBe(413);
    expect(await status(site, COPY, { headers: { Origin: "https://evil.example" } })).toBe(403);
    expect(await status(site, COPY, { method: "PUT" })).toBe(405);
    const noOrigin = await exports.default.fetch(`${site.origin}/api/e`, {
      method: "POST",
      body: JSON.stringify(COPY),
    });
    expect(noOrigin.status).toBe(403);
    expect((await get(`${site.origin}/api/e`)).status).toBe(404);
    for (const origin of ["http://app.localhost", "http://localhost"]) {
      expect(await status({ ...site, origin }, COPY)).toBe(404);
    }
    await updateTenant(site.scope, ctx, { status: "suspended" });
    expect(await status(site, COPY)).toBe(451);
    expect(written()).toEqual([]);
  });
});

type Beacon = (url: string, body: string) => boolean;
// Sends a step from a browser with this sendBeacon (none: an old one), offline for fetch.
const sendStep = (sendBeacon?: Beacon) => {
  vi.stubGlobal("navigator", { sendBeacon });
  const fetched = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
  sendVisitorEvent({ event: "gate_step_click", slug: "guide", step: 1 }, "?s=ig&p=ig.Cabc_-123");
  return fetched;
};

describe("sendVisitorEvent", () => {
  const URL_SENT = "/api/e?s=ig&p=ig.Cabc_-123";
  const BODY = '{"event":"gate_step_click","slug":"guide","step":1}';
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends one beacon", () => {
    const beacon = vi.fn<Beacon>(() => true);
    expect(sendStep(beacon)).not.toHaveBeenCalled();
    expect(beacon.mock.calls).toEqual([[URL_SENT, BODY]]);
  });

  it("falls back to a keepalive fetch, whose failure is ignored", () => {
    const init = { method: "POST", body: BODY, keepalive: true };
    const refused = vi.fn<Beacon>(() => false);
    expect(sendStep(refused).mock.calls).toEqual([[URL_SENT, init]]);
    expect(refused).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
    expect(sendStep().mock.calls).toEqual([[URL_SENT, init]]);
  });
});

describe("when events cannot be written", () => {
  it("serves every request as normal", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const site = await setup([FOLLOW]);
    const Cookie = (await unlockCookie(env, site.tenantId, [], site.id))!.split(";")[0];
    const broken = {
      writeDataPoint() {
        throw new Error("down");
      },
    };
    for (const dataset of [undefined, broken]) {
      Object.assign(env, { EVENTS: dataset });
      expect((await get(`${site.origin}/`)).status).toBe(200);
      expect((await get(`${site.origin}/r/guide`, { Cookie })).status).toBe(200);
      expect((await get(`${site.origin}/d/${site.fileId}`)).status).toBe(302);
      expect((await post(site, "/r/guide", { done: "0" })).status).toBe(303);
      expect(log).toHaveBeenCalledTimes(dataset ? 4 : 0);
    }
  });
});
