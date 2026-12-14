import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/client";
import { type Gate, resources, type Socials, tenants, users } from "~/server/db/schema";
import { createResource } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";

const db = getDb(env.DB);
const APP = "http://app.localhost";
const HONOR = "Honor gate — not verified";
const CHANNEL = "UCabcdefghijklmnopqrstuv";

async function workspace(socials: Socials = {}) {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `g-${user.id.slice(-12)}`;
  const tenant = await createTenant(
    { db, kv: env.KV },
    { ownerUserId: user.id, handle, displayName: "C", socials },
  );
  const cookie = (await startSession(db, user.id)).split(";")[0];
  const scope = tenantScope(tenant.id);
  const resource = await createResource(scope, db, { title: "My Guide" });
  return { tenantId: tenant.id, scope, cookie, resource };
}

const page = async (id: string, cookie: string) =>
  (await exports.default.fetch(`${APP}/resources/${id}`, { headers: { Cookie: cookie } })).text();

// Posts the gates form: the current steps as [kind, value] pairs, plus the pressed button.
function post(
  id: string,
  cookie: string,
  steps: [string, string?][],
  extra: Record<string, string>,
) {
  const body = new FormData();
  body.append("intent", "save-gates");
  body.append("gate-count", String(steps.length));
  steps.forEach(([kind, value], i) => {
    body.append(`gate.${i}.kind`, kind);
    if (value !== undefined) body.append(`gate.${i}.value`, value);
  });
  for (const [name, value] of Object.entries(extra)) body.append(name, value);
  return exports.default.fetch(`${APP}/resources/${id}`, {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: cookie },
    body,
  });
}

const gatesOf = async (id: string) =>
  (await db.select().from(resources).where(eq(resources.id, id)))[0].gates;

describe("/resources/:id gates editor", () => {
  it("adds, edits, reorders and removes gates", async () => {
    const { cookie, resource } = await workspace();
    expect(await page(resource.id, cookie)).toContain("No gates yet.");

    // An email step is complete as added, so it is saved at once.
    let res = await post(resource.id, cookie, [], { op: "add", "new-kind": "email" });
    expect(res.status).toBe(200);
    expect(await gatesOf(resource.id)).toEqual([{ type: "email" }]);

    // A like step starts empty: it is shown to fill in, not saved and not marked invalid.
    res = await post(resource.id, cookie, [["email"]], { op: "add", "new-kind": "like:x" });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Fill in step 2, then save the gates.");
    expect(html).not.toContain('aria-invalid="true"');
    expect(html).toContain('name="gate.1.value"');
    expect(await gatesOf(resource.id)).toEqual([{ type: "email" }]);

    const url = "https://x.com/shara/status/123";
    res = await post(resource.id, cookie, [["email"], ["like:x", url]], { op: "save" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Saved.");
    expect(await gatesOf(resource.id)).toEqual([
      { type: "email" },
      { type: "like", platform: "x", url },
    ]);

    // Edit: a leading @ is dropped from handles.
    const steps: [string, string?][] = [
      ["email"],
      ["like:x", "https://twitter.com/shara/status/9"],
      ["follow:instagram", "@shara.ig"],
      ["follow:youtube", CHANNEL],
    ];
    expect((await post(resource.id, cookie, steps, { op: "save" })).status).toBe(200);
    const saved: Gate[] = [
      { type: "email" },
      { type: "like", platform: "x", url: "https://twitter.com/shara/status/9" },
      { type: "follow", platform: "instagram", handle: "shara.ig" },
      { type: "follow", platform: "youtube", channelId: CHANNEL },
    ];
    expect(await gatesOf(resource.id)).toEqual(saved);
    const shown = await page(resource.id, cookie);
    expect(shown).toContain("Step 3: Follow on Instagram");
    expect(shown).toContain('value="shara.ig"');

    await post(resource.id, cookie, steps, { op: "down:0" });
    expect(await gatesOf(resource.id)).toEqual([saved[1], saved[0], saved[2], saved[3]]);
    await post(resource.id, cookie, steps, { op: "up:3" });
    expect(await gatesOf(resource.id)).toEqual([saved[0], saved[1], saved[3], saved[2]]);
    // Moving past either end is refused.
    expect((await post(resource.id, cookie, steps, { op: "up:0" })).status).toBe(400);
    // Crafted indexes are refused and change nothing.
    const before = await gatesOf(resource.id);
    for (const op of ["down:-1", "remove:99", "down:3", "remove:", "up:1.5"]) {
      expect((await post(resource.id, cookie, steps, { op })).status).toBe(400);
    }
    expect(await gatesOf(resource.id)).toEqual(before);
    await post(resource.id, cookie, steps, { op: "remove:1" });
    expect(await gatesOf(resource.id)).toEqual([saved[0], saved[2], saved[3]]);
  });

  it("shows inline errors and saves nothing for invalid steps", async () => {
    const { cookie, resource } = await workspace();
    for (const [step, message] of [
      [["follow:x", "not a handle!"], "Use 1 to 15 letters, digits or underscores."],
      [["follow:tiktok", ""], "Use 2 to 24 letters"],
      [["follow:youtube", "shara"], "Use the channel ID"],
      [["like:instagram", "https://x.com/shara/status/1"], "Use a link on instagram.com."],
      [["like:x", "https://evilx.com/status/1"], "Use a link on x.com or twitter.com."],
      [["like:x", "https://x.com:8443/a/status/1"], "Use a link on x.com or twitter.com."],
      [["like:youtube", "http://youtube.com/watch?v=1"], "Enter the post&#x27;s https:// link."],
      [["like:tiktok", "tiktok.com/@a/video/1"], "Enter the post&#x27;s https:// link."],
    ] as [[string, string], string][]) {
      const res = await post(resource.id, cookie, [["email"], step], { op: "save" });
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toContain(message);
      expect(html).toContain('aria-invalid="true"');
    }
    expect(await gatesOf(resource.id)).toEqual([]);
    // Subdomains of the platform's host are fine.
    const ok = await post(
      resource.id,
      cookie,
      [["like:youtube", "https://m.youtube.com/watch?v=1"]],
      {
        op: "save",
      },
    );
    expect(ok.status).toBe(200);
  });

  it("refuses an 11th gate, an unknown kind and an unknown action", async () => {
    const { cookie, resource } = await workspace();
    const ten: [string][] = Array.from({ length: 10 }, () => ["email"]);
    expect((await post(resource.id, cookie, ten, { op: "save" })).status).toBe(200);
    expect(await page(resource.id, cookie)).toContain(
      "This resource has the most gates allowed (10).",
    );
    for (const [steps, extra] of [
      [ten, { op: "add", "new-kind": "email" }],
      [[...ten, ["email"]], { op: "save" }],
    ] as [[string][], Record<string, string>][]) {
      const res = await post(resource.id, cookie, steps, extra);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("A resource can have at most 10 gates.");
    }
    expect(await gatesOf(resource.id)).toHaveLength(10);

    for (const [steps, extra, message] of [
      [[["verify"]], { op: "save" }, "Unknown gate."],
      [[], { op: "add", "new-kind": "follow:facebook" }, "Choose a gate to add."],
      [[["email"]], { op: "publish" }, "Unknown action."],
    ] as [[string][], Record<string, string>, string][]) {
      const res = await post(resource.id, cookie, steps, extra);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain(message);
    }
    expect(await gatesOf(resource.id)).toHaveLength(10);
  });

  it("prefills a new follow step with the workspace's handle for that platform", async () => {
    const { cookie, resource } = await workspace({
      x: "shara_x",
      tiktok: "shara.tt",
      youtube: "shara",
    });
    await post(resource.id, cookie, [], { op: "add", "new-kind": "follow:x" });
    await post(resource.id, cookie, [["follow:x", "shara_x"]], {
      op: "add",
      "new-kind": "follow:tiktok",
    });
    expect(await gatesOf(resource.id)).toEqual([
      { type: "follow", platform: "x", handle: "shara_x" },
      { type: "follow", platform: "tiktok", handle: "shara.tt" },
    ]);
    // No Instagram handle in settings, and YouTube follows need a channel ID: both start empty.
    for (const kind of ["follow:instagram", "follow:youtube"]) {
      const res = await post(resource.id, cookie, [], { op: "add", "new-kind": kind });
      expect(await res.text()).toMatch(/name="gate\.0\.value"[^>]*value=""/);
    }
  });

  it("labels social gates as honor gates, never as verified, and email without a label", async () => {
    const { cookie, resource } = await workspace();
    expect(await page(resource.id, cookie)).not.toContain(HONOR);
    await post(resource.id, cookie, [["email"]], { op: "save" });
    expect(await page(resource.id, cookie)).not.toContain(HONOR);
    await post(
      resource.id,
      cookie,
      [["email"], ["follow:x", "shara"], ["like:tiktok", "https://www.tiktok.com/@shara/video/1"]],
      { op: "save" },
    );
    const html = await page(resource.id, cookie);
    expect(html.split(HONOR)).toHaveLength(3);
    expect(html).toContain("Nobody checks that the visitor followed or liked.");
    expect(html).not.toMatch(/\bverified\b(?<!not verified)/i);
  });

  it("404s on another tenant's resource and leaves its gates alone", async () => {
    const mine = await workspace();
    const other = await workspace();
    const res = await post(other.resource.id, mine.cookie, [["email"]], { op: "save" });
    expect(res.status).toBe(404);
    expect(await gatesOf(other.resource.id)).toEqual([]);
  });

  it("refuses changes with 403 in a workspace that is not active", async () => {
    for (const status of ["suspended", "deleted"] as const) {
      const { cookie, tenantId, resource } = await workspace();
      await db.update(tenants).set({ status }).where(eq(tenants.id, tenantId));
      const res = await post(resource.id, cookie, [["email"]], { op: "save" });
      expect(res.status).toBe(403);
      expect(await res.text()).toContain(
        `This workspace is ${status}, so its resources cannot be changed.`,
      );
      expect(await gatesOf(resource.id)).toEqual([]);
    }
  });
});
