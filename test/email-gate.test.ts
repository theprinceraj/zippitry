import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDb } from "~/server/db/client";
import { type Gate, leads, users } from "~/server/db/schema";
import { saveLead } from "~/server/repo/leads";
import {
  createResource,
  deleteResource,
  setResourceBlocks,
  setResourceStatus,
  updateResource,
} from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant } from "~/server/repo/tenants";
import { SESSION_COOKIE, startSession } from "~/server/session";
import { turnstileKeys, verifyTurnstile } from "~/server/turnstile";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const SECRET = "SECRET-only-after-unlock";
const EMAIL = "visitor@example.org";
const FOLLOW: Gate = { type: "follow", platform: "x", handle: "maker" };
const SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const SITE_KEY = "test-turnstile-site-key";
const TEST_SITE_KEY = "1x00000000000000000000AA";
const TEST_SECRET = "1x0000000000000000000000000000000AA";

async function setup(gates: Gate[] = [FOLLOW, { type: "email" }]) {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `e-${user.id.slice(-12)}`;
  const tenant = await createTenant(ctx, { ownerUserId: user.id, handle, displayName: "Name" });
  const scope = tenantScope(tenant.id);
  const row = await createResource(scope, db, { title: "Guide" });
  await setResourceBlocks(
    scope,
    db,
    row.id,
    [{ id: "b", type: "prompt", props: { gated: true, text: SECRET }, children: [] }],
    1,
  );
  await updateResource(scope, db, row.id, { gates });
  await setResourceStatus(scope, db, row.id, "published");
  return { handle, scope, tenantId: tenant.id, resourceId: row.id, userId: user.id };
}

const leadsOf = (tenantId: string) =>
  db.select().from(leads).where(eq(leads.tenantId, tenantId)).orderBy(leads.email);

const visit = (handle: string, path = "/r/guide", cookie = "") =>
  exports.default.fetch(`http://${handle}.localhost${path}`, { headers: { Cookie: cookie } });

type Fields = { done?: string[]; email?: string; token?: string };
function unlock(handle: string, fields: Fields = {}, path = "/r/guide") {
  const { done = ["0"], email = EMAIL, token = "token" } = fields;
  const body = new FormData();
  for (const i of done) body.append("done", i);
  if (email) body.append("email", email);
  if (token) body.append("cf-turnstile-response", token);
  const origin = `http://${handle}.localhost`;
  return exports.default.fetch(`${origin}${path}`, {
    method: "POST",
    body,
    headers: { Origin: origin },
    redirect: "manual",
  });
}

// Answers siteverify; anything else fails the test. Returns the requests it saw.
function mockSiteverify(answer: object) {
  return mockSiteverifyWith(() => Response.json(answer));
}
function mockSiteverifyWith(answer: () => Response) {
  const requests: URLSearchParams[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    expect(request.url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    requests.push(new URLSearchParams(await request.text()));
    return answer();
  });
  return requests;
}
const pass = (handle: string) => ({
  success: true,
  hostname: `${handle}.localhost`,
  action: "email-gate",
  "error-codes": [],
});

// Everything logged, with the messages of errors and their causes spelled out.
let log: string[] = [];
const textOf = (value: unknown): string =>
  value instanceof Error ? `${value.stack} ${textOf(value.cause)}` : JSON.stringify(value);
beforeEach(() => {
  log = [];
  for (const method of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      log.push(args.map(textOf).join(" "));
    });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function expectLocked(res: Response, status: number, message: string, tenantId: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("Set-Cookie")).toBeNull();
  expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  const html = await res.text();
  expect(html).toContain(message);
  expect(html).not.toContain(SECRET);
  expect(html).not.toContain(EMAIL);
  expect(log.join("\n")).not.toContain(EMAIL);
  expect(await leadsOf(tenantId)).toEqual([]);
}

describe("the email step on a locked page", () => {
  it("shows the field, what it is for, the Turnstile script and a no-JS note", async () => {
    const { handle } = await setup();
    const html = await (await visit(handle)).text();
    expect(html.split(`src="${SCRIPT}"`)).toHaveLength(2);
    expect(html).toMatch(/<input[^>]*type="email"[^>]*name="email"/);
    expect(html).toContain("Saved for Name, who can see and export it.");
    expect(html).toContain("Nobody checks that it is yours.");
    expect(html).toMatch(/<noscript>.*This step needs JavaScript/);
    // No token yet (and none without JS), so Unlock is off.
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Unlock</);
    expect(html).not.toContain(SECRET);
  });

  it("drops the follow and like copy when email is the only step, and asks once", async () => {
    const { handle } = await setup([{ type: "email" }, { type: "email" }]);
    const html = await (await visit(handle)).text();
    expect(html).toContain("Unlock in 1 step");
    expect(html.match(/name="email"/g)).toHaveLength(1);
    expect(html).not.toContain("followed or liked");
  });
});

const expectNone = (text: string) => {
  expect(text).not.toContain("challenges.cloudflare.com");
  expect(text).not.toContain(SITE_KEY);
};

describe("where Turnstile must not load", () => {
  it("stays off profiles, unlocked pages and the owner preview", async () => {
    const { handle, resourceId, userId } = await setup();
    // The profile's paste box has the public site key; its script waits for the visitor.
    expect(await (await visit(handle, "/")).text()).not.toContain("challenges.cloudflare.com");

    mockSiteverify(pass(handle));
    const cookie = (await unlock(handle)).headers.get("Set-Cookie")!.split(";")[0];
    for (const path of ["/r/guide", "/r/guide.data"]) {
      const text = await (await visit(handle, path, cookie)).text();
      expect(text).toContain(SECRET);
      expectNone(text);
    }

    const session = (await startSession(db, userId)).split(";")[0];
    expect(session).toContain(SESSION_COOKIE);
    const preview = await exports.default.fetch(
      `http://app.localhost/resources/${resourceId}/preview`,
      { headers: { Cookie: session } },
    );
    expect(preview.status).toBe(200);
    expectNone(await preview.text());
  });

  it("stays off resources without an email gate, with or without gates", async () => {
    for (const gates of [[FOLLOW], []]) {
      const { handle } = await setup(gates);
      const res = await visit(handle);
      expect(res.status).toBe(200);
      expectNone(await res.text());
    }
  });
});

describe("posting the email step", () => {
  it("verifies the token, stores one normalized lead and unlocks", async () => {
    const { handle, tenantId, resourceId } = await setup();
    const requests = mockSiteverify(pass(handle));
    const res = await unlock(handle, { email: "  Visitor@Example.org " });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/r/guide");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const cookie = res.headers.get("Set-Cookie")!;
    expect(cookie).toMatch(/^zp_u=/);
    expect(atob(cookie.slice(5).split(".")[0])).not.toContain("@");
    expect(requests.map((r) => Object.fromEntries(r))).toEqual([
      { secret: "test-turnstile-secret", response: "token" },
    ]);
    expect(await leadsOf(tenantId)).toMatchObject([{ tenantId, resourceId, email: EMAIL }]);
    const html = await (await visit(handle, "/r/guide", cookie.split(";")[0])).text();
    expect(html).toContain(SECRET);
    expect(html).not.toContain(EMAIL);
  });

  it("answers a repeated email exactly like a new one, and keeps one row", async () => {
    const { handle, tenantId } = await setup();
    mockSiteverify(pass(handle));
    const first = await unlock(handle);
    const second = await unlock(handle);
    expect([second.status, second.headers.get("Location")]).toEqual([
      first.status,
      first.headers.get("Location"),
    ]);
    expect(second.headers.get("Set-Cookie")).toMatch(/^zp_u=/);
    expect(await leadsOf(tenantId)).toHaveLength(1);
  });

  it("works through the .data endpoint", async () => {
    const { handle, tenantId } = await setup();
    mockSiteverify(pass(handle));
    const res = await unlock(handle, {}, "/r/guide.data");
    expect(res.headers.get("Set-Cookie")).toMatch(/^zp_u=/);
    expect(await res.text()).not.toContain(EMAIL);
    expect(await leadsOf(tenantId)).toHaveLength(1);
  });

  it("refuses bad emails and unfinished steps before spending the token", async () => {
    const { handle, tenantId } = await setup();
    const requests = mockSiteverify(pass(handle));
    for (const email of ["", "nope", "a@b", `${"a".repeat(250)}@example.org`]) {
      const res = await unlock(handle, { email });
      await expectLocked(res, 400, "Enter a valid email address.", tenantId);
    }
    await expectLocked(await unlock(handle, { done: [] }), 400, "Finish every step", tenantId);
    expect(requests).toEqual([]);
  });

  it("refuses a missing or oversize token without asking Cloudflare", async () => {
    const { handle, tenantId } = await setup();
    const requests = mockSiteverify(pass(handle));
    for (const token of ["", "x".repeat(2049)]) {
      await expectLocked(await unlock(handle, { token }), 400, "The bot check failed.", tenantId);
    }
    expect(requests).toEqual([]);
  });

  it("refuses a token that fails, or was made for another host or action", async () => {
    const { handle, tenantId } = await setup();
    const good = pass(handle);
    for (const answer of [
      { success: false, "error-codes": ["invalid-input-response"] },
      { success: false, "error-codes": ["timeout-or-duplicate"] },
      { ...good, hostname: "other.localhost" },
      { ...good, hostname: undefined },
      { ...good, action: "report" },
      { ...good, action: undefined },
    ]) {
      const requests = mockSiteverify(answer);
      await expectLocked(await unlock(handle), 400, "The bot check failed.", tenantId);
      expect(requests).toHaveLength(1);
      vi.mocked(fetch).mockRestore();
    }
  });

  it("stores and unlocks nothing when siteverify cannot answer", async () => {
    const { handle, tenantId } = await setup();
    for (const answer of [
      () => {
        throw new TypeError("network");
      },
      () => new Response("Bad gateway", { status: 502 }),
      () => Response.json({ success: false, "error-codes": ["internal-error"] }),
      // Valid JSON, but not siteverify's answer.
      () => Response.json({ success: "true" }),
      () => Response.json(null),
      () => Response.json([pass(handle)]),
      () => Response.json({ success: false, "error-codes": ["invalid-input-secret"] }),
    ]) {
      const requests = mockSiteverifyWith(answer);
      await expectLocked(await unlock(handle), 503, "The bot check could not run.", tenantId);
      expect(requests).toHaveLength(1);
      vi.mocked(fetch).mockRestore();
    }
  });

  it("stays locked when the lead cannot be stored, without logging the email", async () => {
    const { handle, tenantId } = await setup();
    mockSiteverify(pass(handle));
    await env.DB.prepare(
      `CREATE TRIGGER no_leads BEFORE INSERT ON leads BEGIN SELECT RAISE(ABORT, 'down'); END`,
    ).run();
    try {
      const res = await unlock(handle);
      await expectLocked(res, 503, "Your email could not be saved.", tenantId);
    } finally {
      await env.DB.prepare("DROP TRIGGER no_leads").run();
    }
    expect(log.join("\n")).toContain("saving a lead failed");
  });

  it("gives up on a siteverify that does not answer in time", async () => {
    const { handle, tenantId } = await setup();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(10));
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("timed out")));
        }),
    );
    await expectLocked(await unlock(handle), 503, "The bot check could not run.", tenantId);
    expect(spy).toHaveBeenCalledWith(10_000);
  });

  it("grants no unlock when the resource is deleted before the lead is stored", async () => {
    const { handle, scope, tenantId, resourceId } = await setup();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await deleteResource(scope, db, resourceId);
      return Response.json(pass(handle));
    });
    const res = await unlock(handle, {}, "/r/guide.data");
    expect(res.status).toBe(503);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(await leadsOf(tenantId)).toEqual([]);
  });

  it("keeps 409 for a broken like link next to an email step", async () => {
    const { handle, tenantId, resourceId } = await setup();
    const requests = mockSiteverify(pass(handle));
    await env.DB.prepare("UPDATE resources SET gates = ? WHERE id = ?")
      .bind(
        JSON.stringify([{ type: "like", platform: "x", url: "not a url" }, { type: "email" }]),
        resourceId,
      )
      .run();
    await expectLocked(await unlock(handle), 409, "be unlocked yet.", tenantId);
    expect(requests).toEqual([]);
    // Nor does the page load Turnstile for a resource that cannot be unlocked.
    expectNone(await (await visit(handle)).text());
  });
});

const set = (keys: object) => Object.assign(env, keys);

describe("without Turnstile keys", () => {
  const { TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY } = env;
  afterEach(() => {
    set({ TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY });
  });

  it("shows the step as unavailable and refuses the post", async () => {
    const { handle, tenantId } = await setup();
    const requests = mockSiteverify(pass(handle));
    for (const missing of ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"]) {
      set({ TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY, [missing]: "" });
      const html = await (await visit(handle)).text();
      expect(html).toContain("Not available yet");
      expect(html).not.toContain("challenges.cloudflare.com");
      expect(html).not.toContain('name="email"');
      await expectLocked(await unlock(handle), 409, "be unlocked yet.", tenantId);
    }
    expect(requests).toEqual([]);
  });

  it("counts Cloudflare's test keys only on localhost", async () => {
    const test = { TURNSTILE_SITE_KEY: TEST_SITE_KEY, TURNSTILE_SECRET_KEY: TEST_SECRET };
    expect(turnstileKeys({ ...test, ROOT_DOMAIN: "localhost" })).not.toBeNull();
    for (const keys of [
      test,
      { ...test, TURNSTILE_SITE_KEY: "real" },
      { ...test, TURNSTILE_SECRET_KEY: "real" },
    ]) {
      expect(turnstileKeys({ ...keys, ROOT_DOMAIN: "example.com" })).toBeNull();
    }
    // Their answer names example.com and no action.
    mockSiteverify({ success: true, hostname: "example.com", "error-codes": [] });
    const request = { token: "XXXX.DUMMY.TOKEN.XXXX", hostname: "a.localhost", action: "x" };
    expect(await verifyTurnstile({ ...test, ROOT_DOMAIN: "localhost" }, request)).toBe("ok");
    expect(await verifyTurnstile({ ...test, ROOT_DOMAIN: "example.com" }, request)).toBe(
      "unavailable",
    );
  });
});

describe("leads", () => {
  it("are unique per workspace, resource and email", async () => {
    const a = await setup();
    const b = await setup();
    const second = await createResource(a.scope, db, { title: "Second" });
    await saveLead(a.scope, db, a.resourceId, EMAIL);
    await saveLead(a.scope, db, a.resourceId, EMAIL.toUpperCase());
    await saveLead(a.scope, db, second.id, EMAIL);
    await saveLead(b.scope, db, b.resourceId, EMAIL);
    expect(await leadsOf(a.tenantId)).toHaveLength(2);
    expect(await leadsOf(b.tenantId)).toHaveLength(1);
  });

  it("outlive their resource, detached, with its title at deletion", async () => {
    const a = await setup();
    const second = await createResource(a.scope, db, { title: "Second" });
    await saveLead(a.scope, db, a.resourceId, EMAIL);
    await saveLead(a.scope, db, a.resourceId, "other@example.org");
    await saveLead(a.scope, db, second.id, EMAIL);
    await updateResource(a.scope, db, a.resourceId, { title: "Renamed" });
    expect(await deleteResource(a.scope, db, a.resourceId)).toMatchObject({ id: a.resourceId });
    const rows = await leadsOf(a.tenantId);
    expect(rows.filter((row) => row.resourceId === null)).toMatchObject([
      { email: "other@example.org", resourceTitle: "Renamed" },
      { email: EMAIL, resourceTitle: "Renamed" },
    ]);
    expect(rows.filter((row) => row.resourceId !== null)).toMatchObject([
      { email: EMAIL, resourceId: second.id, resourceTitle: null },
    ]);
  });

  it("may repeat an email across deleted resources, even with the same title", async () => {
    const a = await setup();
    const second = await createResource(a.scope, db, { title: "Guide" });
    for (const id of [a.resourceId, second.id]) {
      await saveLead(a.scope, db, id, EMAIL);
      expect(await deleteResource(a.scope, db, id)).toMatchObject({ id });
    }
    const kept = { email: EMAIL, resourceId: null, resourceTitle: "Guide" };
    expect(await leadsOf(a.tenantId)).toMatchObject([kept, kept]);
  });

  it("are untouched by another workspace's delete", async () => {
    const a = await setup();
    const b = await setup();
    await saveLead(a.scope, db, a.resourceId, EMAIL);
    const before = await leadsOf(a.tenantId);
    expect(await deleteResource(b.scope, db, a.resourceId)).toBeUndefined();
    expect(await leadsOf(a.tenantId)).toEqual(before);
    expect(before).toMatchObject([{ resourceId: a.resourceId, resourceTitle: null }]);
  });
});
