import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { DONE_DELAY_MS } from "~/components/gates/gate-modal";
import { gateStep } from "~/components/gates/steps";
import { getDb } from "~/server/db/client";
import { type Gate, users } from "~/server/db/schema";
import {
  createResource,
  setResourceBlocks,
  setResourceStatus,
  updateResource,
} from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant, updateTenant } from "~/server/repo/tenants";
import { readUnlocks } from "~/server/unlock";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const SECRET = "SECRET-only-after-unlock";
const CHANNEL = `UC${"a".repeat(22)}`;
const HONOR: Gate[] = [
  { type: "follow", platform: "x", handle: "maker" },
  { type: "like", platform: "x", url: "https://x.com/maker/status/12345" },
  { type: "follow", platform: "youtube", channelId: CHANNEL },
];

async function creator() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `g-${user.id.slice(-12)}`;
  const tenant = await createTenant(ctx, { ownerUserId: user.id, handle, displayName: "Name" });
  return { handle, tenantId: tenant.id, scope: tenantScope(tenant.id) };
}

async function resource(
  scope: ReturnType<typeof tenantScope>,
  title: string,
  gates: Gate[] = HONOR,
  publish = true,
) {
  const row = await createResource(scope, db, { title });
  await setResourceBlocks(
    scope,
    db,
    row.id,
    [{ id: "b", type: "prompt", props: { gated: true, text: SECRET }, children: [] }],
    1,
  );
  await updateResource(scope, db, row.id, { gates });
  if (publish) await setResourceStatus(scope, db, row.id, "published");
  return row;
}

const visit = (handle: string, path: string, cookie?: string) =>
  exports.default.fetch(`http://${handle}.localhost${path}`, {
    headers: cookie ? { Cookie: cookie } : {},
  });

const form = (done: number[]) => {
  const body = new FormData();
  for (const i of done) body.append("done", String(i));
  return body;
};

// The modal's post, from the page itself unless `headers` say otherwise.
const unlock = (
  handle: string,
  slug: string,
  done = [0, 1, 2],
  headers: Record<string, string> = { Origin: `http://${handle}.localhost` },
  path = `/r/${slug}`,
) =>
  exports.default.fetch(`http://${handle}.localhost${path}`, {
    method: "POST",
    body: form(done),
    headers,
    redirect: "manual",
  });

const pair = (res: Response) => res.headers.get("Set-Cookie")!.split(";")[0];

describe("gateStep", () => {
  it("opens each platform's intent or profile link", () => {
    const gates: Gate[] = [
      ...HONOR,
      { type: "follow", platform: "instagram", handle: "maker" },
      { type: "follow", platform: "tiktok", handle: "maker" },
      { type: "like", platform: "instagram", url: "https://www.instagram.com/p/abc/" },
      { type: "like", platform: "tiktok", url: "https://www.tiktok.com/@maker/video/1" },
      { type: "like", platform: "youtube", url: "https://youtu.be/xyz" },
      { type: "like", platform: "x", url: "https://x.com/maker" },
    ];
    const hrefs = gates.map((gate) => gateStep(gate).href);
    expect(hrefs).toEqual([
      "https://x.com/intent/follow?screen_name=maker",
      "https://x.com/intent/like?tweet_id=12345",
      `https://www.youtube.com/channel/${CHANNEL}?sub_confirmation=1`,
      "https://www.instagram.com/maker/",
      "https://www.tiktok.com/@maker",
      "https://www.instagram.com/p/abc/",
      "https://www.tiktok.com/@maker/video/1",
      "https://youtu.be/xyz",
      // No post id in the link: the like intent cannot be built, so the link itself opens.
      "https://x.com/maker",
    ]);
  });

  it("labels steps without claiming anything is checked", () => {
    expect(HONOR.map((gate) => gateStep(gate).label)).toEqual([
      "Follow @maker on X",
      "Like the post on X",
      "Subscribe on YouTube",
    ]);
    expect(gateStep({ type: "email" })).toEqual({
      label: "Enter your email address",
      href: null,
    });
  });
});

describe("gateStep on a broken stored link", () => {
  it("gives no link instead of throwing or passing it on", () => {
    for (const platform of ["x", "instagram", "tiktok", "youtube"] as const) {
      for (const url of ["not a url", "", "javascript:alert(1)", "http://x.com/a/status/1"]) {
        expect(gateStep({ type: "like", platform, url }).href).toBeNull();
      }
    }
  });
});

describe("the gate modal on /r/:slug", () => {
  it("lists the gates as numbered steps opening in a new tab, Done waiting ~3 s", async () => {
    const { handle, scope } = await creator();
    await resource(scope, "Guide");
    const res = await visit(handle, "/r/guide");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    const html = await res.text();
    expect(html).toContain("Unlock in 3 steps");
    expect(html).toMatch(/<dialog[^>]* open=""/);
    const items = [...html.matchAll(/<li[^>]*>.*?<\/li>/g)].map((m) => m[0]);
    expect(items).toHaveLength(3);
    expect(items[0]).toContain(">1</span>");
    expect(items[0]).toContain("Follow @maker on X");
    expect(items[0]).toContain(
      'href="https://x.com/intent/follow?screen_name=maker" target="_blank" rel="noopener noreferrer"',
    );
    // Without JS the checkboxes work; the browser makes every one required.
    const done = items[2].match(/<input [^>]*>/)![0];
    for (const attr of ['type="checkbox"', 'name="done"', 'value="2"', 'required=""']) {
      expect(done).toContain(attr);
    }
    expect(done).not.toContain("disabled");
    expect(html).not.toMatch(/verified/i);
    expect(html).not.toContain(SECRET);
    expect(DONE_DELAY_MS).toBe(3000);
  });

  it("sets the cookie once every step is done, and the page then shows the content", async () => {
    const { handle, tenantId, scope } = await creator();
    const row = await resource(scope, "Guide");
    const res = await unlock(handle, "guide");
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/r/guide");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("Set-Cookie")).toMatch(/^zp_u=.*; HttpOnly; Secure; SameSite=Lax$/);
    const cookie = pair(res);
    const unlocks = await readUnlocks(
      new Request("http://x/", { headers: { Cookie: cookie } }),
      env,
      tenantId,
    );
    expect([...unlocks]).toEqual([row.id]);

    const page = await visit(handle, "/r/guide", cookie);
    expect(page.headers.get("Cache-Control")).toBe("private, no-store");
    const html = await page.text();
    expect(html).toContain(SECRET);
    expect(html).not.toContain("<dialog");
  });

  it("keeps the resources this visitor already unlocked", async () => {
    const { handle, tenantId, scope } = await creator();
    const first = await resource(scope, "First");
    const second = await resource(scope, "Second");
    const cookie = pair(await unlock(handle, "first"));
    const res = await unlock(handle, "second", [0, 1, 2], {
      Origin: `http://${handle}.localhost`,
      Cookie: cookie,
    });
    const unlocks = await readUnlocks(
      new Request("http://x/", { headers: { Cookie: pair(res) } }),
      env,
      tenantId,
    );
    expect([...unlocks]).toEqual([first.id, second.id]);
  });

  it("unlocks through the single-fetch .data endpoint too", async () => {
    const { handle, scope } = await creator();
    await resource(scope, "Guide");
    const res = await unlock(handle, "guide", [0, 1, 2], undefined, "/r/guide.data");
    expect(res.headers.get("Set-Cookie")).toMatch(/^zp_u=/);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await res.text()).not.toContain(SECRET);
  });

  it("refuses an unfinished list, without a cookie", async () => {
    const { handle, scope } = await creator();
    await resource(scope, "Guide");
    const res = await unlock(handle, "guide", [0, 2]);
    expect(res.status).toBe(400);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const html = await res.text();
    expect(html).toContain("Finish every step, then press Unlock.");
    expect(html).not.toContain(SECRET);
  });

  it("answers 400 to a body that is not a form", async () => {
    const { handle, scope } = await creator();
    await resource(scope, "Guide");
    const origin = `http://${handle}.localhost`;
    for (const type of ["application/json", "multipart/form-data"]) {
      const res = await exports.default.fetch(`${origin}/r/guide`, {
        method: "POST",
        body: '{"done":[0,1,2]}',
        headers: { Origin: origin, "Content-Type": type },
        redirect: "manual",
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("Set-Cookie")).toBeNull();
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await res.text()).toContain("Finish every step, then press Unlock.");
    }
  });

  it("stays up and locked when a stored gate has a broken link", async () => {
    const { handle, scope } = await creator();
    const row = await resource(scope, "Guide");
    // Straight to D1: the write schema would refuse it.
    const broken = [HONOR[0], { type: "like", platform: "x", url: "not a url" }];
    await env.DB.prepare("UPDATE resources SET gates = ? WHERE id = ?")
      .bind(JSON.stringify(broken), row.id)
      .run();
    const page = await visit(handle, "/r/guide");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Not available yet");
    expect(html).not.toContain(SECRET);
    const res = await unlock(handle, "guide", [0, 1]);
    expect(res.status).toBe(409);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("refuses a post without the page's own Origin", async () => {
    const { handle, scope } = await creator();
    await resource(scope, "Guide");
    const origins: Record<string, string>[] = [
      {},
      { Origin: "http://other.localhost" },
      { Origin: "null" },
    ];
    for (const headers of origins) {
      const res = await unlock(handle, "guide", [0, 1, 2], headers);
      expect(res.status).toBe(403);
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
  });

  it("refuses resources the page could not unlock", async () => {
    const mine = await creator();
    const other = await creator();
    await resource(mine.scope, "Open", []);
    await resource(mine.scope, "Draft", HONOR, false);
    await resource(other.scope, "Theirs");
    for (const slug of ["open", "draft", "theirs", "missing"]) {
      const res = await unlock(mine.handle, slug);
      expect(res.status).toBe(404);
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
    const app = await exports.default.fetch("http://app.localhost/r/theirs", {
      method: "POST",
      body: form([0, 1, 2]),
      headers: { Origin: "http://app.localhost" },
    });
    expect(app.status).toBe(404);
  });

  it("refuses a suspended workspace", async () => {
    const { handle, scope } = await creator();
    await resource(scope, "Guide");
    await updateTenant(scope, ctx, { status: "suspended" });
    const res = await unlock(handle, "guide");
    expect(res.status).toBe(451);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("leaves a resource with an email step locked until email gates exist", async () => {
    const { handle, scope } = await creator();
    await resource(scope, "Guide", [HONOR[0], { type: "email" }]);
    const html = await (await visit(handle, "/r/guide")).text();
    expect(html).toContain("Not available yet");
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Unlock</);
    const res = await unlock(handle, "guide", [0, 1]);
    expect(res.status).toBe(409);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });
});
