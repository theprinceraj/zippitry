import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { REPORT_DETAILS_MAX, REPORT_REASON_LABELS } from "~/lib/report";
import { getDb } from "~/server/db/client";
import { REPORT_REASONS, REPORT_STATUSES, reports, tenants, users } from "~/server/db/schema";
import { saveReport } from "~/server/repo/reports";
import {
  createResource,
  deleteResource,
  setResourceStatus,
  updateResource,
} from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const DETAILS = "The file PRIVATE-DETAILS is malware";

async function setup() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `r-${user.id.slice(-12)}`;
  const tenant = await createTenant(ctx, { ownerUserId: user.id, handle, displayName: "Name" });
  const scope = tenantScope(tenant.id);
  const row = await createResource(scope, db, { title: "Guide" });
  await setResourceStatus(scope, db, row.id, "published");
  return { handle, scope, tenantId: tenant.id, resourceId: row.id, userId: user.id };
}

const reportsOf = (tenantId: string) =>
  db.select().from(reports).where(eq(reports.tenantId, tenantId)).orderBy(reports.id);

const visit = (host: string, path = "/report", cookie = "") =>
  exports.default.fetch(`http://${host}.localhost${path}`, { headers: { Cookie: cookie } });

// Each post comes from its own address unless it names one, so only the limit's test meets it.
let posts = 0;
const nextIp = () => `198.51.100.${++posts}`;
type Post = {
  reason?: string;
  details?: string;
  token?: string;
  path?: string;
  ip?: string;
  // The hidden field naming the resource.
  target?: string;
};
function send(host: string, post: Post = {}, headers: Record<string, string> = {}) {
  const { reason = "malware", details = DETAILS, token = "token", path = "/report" } = post;
  const body = new FormData();
  body.append("reason", reason);
  body.append("details", details);
  if (token) body.append("cf-turnstile-response", token);
  if (post.target) body.append("resource", post.target);
  const origin = `http://${host}.localhost`;
  return exports.default.fetch(`${origin}${path}`, {
    method: "POST",
    body,
    headers: { Origin: origin, "CF-Connecting-IP": post.ip ?? nextIp(), ...headers },
    redirect: "manual",
  });
}

const targetIn = (html: string) =>
  html.match(/<input type="hidden" name="resource" value="([^"]+)"/)?.[1];
// Opens the form for a resource, as a visitor does, and returns its hidden field.
async function openForm(handle: string, slug = "guide") {
  const target = targetIn(await (await visit(handle, `/report?resource=${slug}`)).text());
  if (!target) throw new Error("the form names no resource");
  return target;
}

// Answers siteverify; anything else fails the test. Returns the requests it saw.
function mockSiteverify(answer: object) {
  const requests: URLSearchParams[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    expect(request.url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    requests.push(new URLSearchParams(await request.text()));
    return Response.json(answer);
  });
  return requests;
}
const pass = (handle: string) => ({
  success: true,
  hostname: `${handle}.localhost`,
  action: "report",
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

async function expectRefused(res: Response, status: number, message: string, tenantId: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  const html = await res.text();
  expect(html).toContain(message);
  expect(log.join("\n")).not.toContain("PRIVATE-DETAILS");
  expect(await reportsOf(tenantId)).toEqual([]);
  return html;
}

describe("<handle>.<root>/report", () => {
  it("shows the form, private and not indexed", async () => {
    const { handle } = await setup();
    const res = await visit(handle);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("Vary")).toContain("Cookie");
    const html = await res.text();
    expect(html).toContain('<meta name="robots" content="noindex"/>');
    expect(html.split(`src="${SCRIPT}"`)).toHaveLength(2);
    expect(html).toContain("Report this page");
    expect(html).toContain("It is anonymous");
    expect(html).toContain("the creator is not told");
    expect(html).toMatch(/<label for="reason"/);
    expect(html).toMatch(/<label for="details"/);
    for (const reason of REPORT_REASONS) expect(html).toContain(`<option value="${reason}"`);
    expect(Object.keys(REPORT_REASON_LABELS)).toEqual([...REPORT_REASONS]);
    expect(html).toMatch(/<noscript>.*This form needs JavaScript/);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Send report</);
  });

  it("names a published resource, and treats any other slug as none", async () => {
    const mine = await setup();
    const other = await setup();
    const theirs = await createResource(other.scope, db, { title: "Their secret" });
    await setResourceStatus(other.scope, db, theirs.id, "published");
    await createResource(mine.scope, db, { title: "My draft" });
    const html = await (await visit(mine.handle, "/report?resource=guide")).text();
    expect(html).toContain("Report this resource");
    expect(html).toContain("“Guide” by ");
    for (const slug of ["my-draft", "their-secret", "nope", ""]) {
      const res = await visit(mine.handle, `/report?resource=${slug}`);
      expect(res.status).toBe(200);
      const page = await res.text();
      expect(page).toContain("Report this page");
      expect(page).not.toContain("My draft");
      expect(page).not.toContain("Their secret");
    }
  });

  it("404s on other hosts and unknown workspaces, for GET and POST", async () => {
    for (const host of ["app", "nobody-here"]) {
      expect((await visit(host)).status).toBe(404);
      expect((await send(host)).status).toBe(404);
    }
    expect((await exports.default.fetch("http://localhost/report")).status).toBe(404);
  });

  it("answers 451 for a suspended workspace, for GET and POST", async () => {
    const { handle, tenantId } = await setup();
    await db.update(tenants).set({ status: "suspended" }).where(eq(tenants.id, tenantId));
    expect((await visit(handle)).status).toBe(451);
    expect((await send(handle)).status).toBe(451);
    expect(await reportsOf(tenantId)).toEqual([]);
  });

  it("is linked from the public resource page, not from the owner preview", async () => {
    const { handle, resourceId, userId } = await setup();
    const html = await (await visit(handle, "/r/guide")).text();
    expect(html).toContain('href="/report?resource=guide"');
    const session = (await startSession(db, userId)).split(";")[0];
    const preview = await visit("app", `/resources/${resourceId}/preview`, session);
    expect(preview.status).toBe(200);
    expect(await preview.text()).not.toContain("/report");
  });

  it("loads Turnstile only with the form", async () => {
    const { handle } = await setup();
    for (const path of ["/", "/r/guide", "/report?sent=1"]) {
      const res = await visit(handle, path);
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain("challenges.cloudflare.com");
    }
  });
});

describe("posting a report", () => {
  it("stores an open report of the resource and redirects to a page that says so", async () => {
    const { handle, tenantId, resourceId } = await setup();
    const requests = mockSiteverify(pass(handle));
    const res = await send(handle, {
      target: await openForm(handle),
      details: `  ${DETAILS}\r\nline two `,
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/report?sent=1");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(requests).toHaveLength(1);
    const rows = await reportsOf(tenantId);
    // Every column, so nothing about the visitor can slip in.
    const [{ id, createdAt, ...row }] = rows;
    expect(rows).toHaveLength(1);
    expect(id).not.toBe("");
    expect(createdAt).toBeInstanceOf(Date);
    expect(row).toEqual({
      tenantId,
      resourceId,
      resourceTitle: null,
      reason: "malware",
      details: `${DETAILS}\nline two`,
      status: "open",
    });
    const html = await (await visit(handle, "/report?sent=1")).text();
    expect(html).toContain("Report sent");
    expect(html).not.toContain("<textarea");
    expect(await reportsOf(tenantId)).toHaveLength(1);
  });

  it("stays on the resource the form showed when its status or slug changes", async () => {
    const { handle, scope, tenantId, resourceId } = await setup();
    mockSiteverify(pass(handle));
    const target = await openForm(handle);
    const path = "/report?resource=guide";
    const post = async () => {
      expect((await send(handle, { target, path })).headers.get("Location")).toBe("/report?sent=1");
    };
    await setResourceStatus(scope, db, resourceId, "draft");
    await post();
    await updateResource(scope, db, resourceId, { slug: "moved" });
    await post();
    // Another resource takes the slug.
    const taker = await createResource(scope, db, { title: "Guide" });
    expect(taker.slug).toBe("guide");
    await setResourceStatus(scope, db, taker.id, "published");
    await post();
    const rows = await reportsOf(tenantId);
    expect(rows.map((row) => row.resourceId)).toEqual([resourceId, resourceId, resourceId]);
  });

  it("answers 409 when the resource was deleted, then takes a report of the page", async () => {
    const { handle, scope, tenantId, resourceId } = await setup();
    mockSiteverify(pass(handle));
    const target = await openForm(handle);
    await deleteResource(scope, db, resourceId);
    // Its slug now names another resource, which the form must not switch to.
    const taker = await createResource(scope, db, { title: "Guide" });
    await setResourceStatus(scope, db, taker.id, "published");
    const res = await send(handle, { target, path: "/report?resource=guide" });
    const html = await expectRefused(res, 409, "This resource is no longer there.", tenantId);
    expect(html).toContain("PRIVATE-DETAILS");
    expect(html).toMatch(/<option value="malware" selected=""/);
    expect(html).toContain("Report this page");
    expect(targetIn(html)).toBeUndefined();
    expect((await send(handle, { path: "/report?resource=guide" })).status).toBe(303);
    expect(await reportsOf(tenantId)).toMatchObject([{ resourceId: null, resourceTitle: null }]);
  });

  it("treats every id it did not issue here alike, so drafts cannot be found", async () => {
    const mine = await setup();
    const other = await setup();
    const draft = await createResource(mine.scope, db, { title: "Draft" });
    mockSiteverify(pass(mine.handle));
    const issued = await openForm(mine.handle);
    const sig = issued.split(".")[1];
    const targets = [
      undefined,
      draft.id,
      `${draft.id}.${sig}`,
      `${crypto.randomUUID()}.${sig}`,
      `${issued}.x`,
      `${mine.resourceId}.!`,
      // Issued, but for another workspace.
      await openForm(other.handle),
    ];
    const answers = [];
    for (const target of targets) {
      const res = await send(mine.handle, { target, details: " " });
      answers.push([res.status, res.headers.get("Location"), await res.text()]);
    }
    expect(answers).toEqual(targets.map(() => [303, "/report?sent=1", ""]));
    const rows = await reportsOf(mine.tenantId);
    expect(rows).toHaveLength(targets.length);
    for (const row of rows) {
      expect(row).toMatchObject({ resourceId: null, resourceTitle: null, details: null });
    }
    expect(await reportsOf(other.tenantId)).toEqual([]);
  });

  it("refuses a body over 64 KB, or of unknown size, unread", async () => {
    const { handle, tenantId } = await setup();
    const requests = mockSiteverify(pass(handle));
    const res = await send(handle, { details: "x".repeat(64 * 1024) });
    const html = await expectRefused(res, 413, "The report is too large.", tenantId);
    expect(html).not.toContain("xxxxx");
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("reason=spam"));
        controller.close();
      },
    });
    const unsized = await exports.default.fetch(`http://${handle}.localhost/report`, {
      method: "POST",
      body,
      headers: {
        Origin: `http://${handle}.localhost`,
        "CF-Connecting-IP": nextIp(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
    });
    expect(unsized.status).toBe(413);
    expect(requests).toEqual([]);
  });

  it("needs the page's own Origin", async () => {
    const { handle, tenantId } = await setup();
    const requests = mockSiteverify(pass(handle));
    const missing = await exports.default.fetch(`http://${handle}.localhost/report`, {
      method: "POST",
      body: new URLSearchParams({ reason: "spam", "cf-turnstile-response": "token" }),
      headers: { "CF-Connecting-IP": nextIp() },
    });
    expect(missing.status).toBe(403);
    expect((await send(handle, {}, { Origin: "http://other.localhost" })).status).toBe(403);
    expect(requests).toEqual([]);
    expect(await reportsOf(tenantId)).toEqual([]);
  });

  it("refuses bad input before spending the token, keeping what was typed", async () => {
    const { handle, tenantId } = await setup();
    const requests = mockSiteverify(pass(handle));
    for (const reason of ["", "nope"]) {
      const res = await send(handle, { reason });
      const html = await expectRefused(res, 400, "Choose a reason.", tenantId);
      expect(html).toMatch(/<textarea[^>]*>The file PRIVATE-DETAILS is malware</);
      expect(html).toMatch(/<select[^>]*aria-describedby="reason-error"[^>]*aria-invalid="true"/);
    }
    const long = await send(handle, { details: "x".repeat(REPORT_DETAILS_MAX + 1) });
    const html = await expectRefused(long, 400, "Use at most 1000 characters.", tenantId);
    expect(html).toMatch(/<option value="malware" selected=""/);
    expect(html).not.toContain("x".repeat(REPORT_DETAILS_MAX + 1));
    expect(requests).toEqual([]);
  });

  it("counts a line break as one character, as the browser does", async () => {
    const { handle, tenantId } = await setup();
    mockSiteverify(pass(handle));
    const details = `a${"\r\n".repeat(REPORT_DETAILS_MAX - 2)}b`;
    expect((await send(handle, { details })).status).toBe(303);
    expect((await reportsOf(tenantId))[0].details).toHaveLength(REPORT_DETAILS_MAX);
  });

  it("refuses a missing token, or one made for another form or host", async () => {
    const { handle, tenantId } = await setup();
    const good = pass(handle);
    for (const [answer, token] of [
      [good, ""],
      [{ ...good, action: "email-gate" }, "token"],
      [{ ...good, hostname: "other.localhost" }, "token"],
      [{ success: false, "error-codes": ["timeout-or-duplicate"] }, "token"],
    ] as const) {
      mockSiteverify(answer);
      const res = await send(handle, { token });
      const html = await expectRefused(res, 400, "The bot check failed.", tenantId);
      expect(html).toContain("PRIVATE-DETAILS");
      vi.mocked(fetch).mockRestore();
    }
  });

  it("answers 503 when the bot check cannot run", async () => {
    const { handle, tenantId } = await setup();
    mockSiteverify({ success: false, "error-codes": ["internal-error"] });
    const res = await send(handle);
    expect(res.headers.get("Location")).toBeNull();
    await expectRefused(res, 503, "The bot check could not run.", tenantId);
  });

  it("answers 503 when the report cannot be stored, without logging the details", async () => {
    const { handle, tenantId } = await setup();
    mockSiteverify(pass(handle));
    await env.DB.prepare(
      `CREATE TRIGGER no_reports BEFORE INSERT ON reports BEGIN SELECT RAISE(ABORT, 'down'); END`,
    ).run();
    try {
      await expectRefused(await send(handle), 503, "could not be saved.", tenantId);
    } finally {
      await env.DB.prepare("DROP TRIGGER no_reports").run();
    }
    expect(log.join("\n")).toContain("saving a report failed");
  });

  it("limits each network to 10 posts a minute, on this form alone", async () => {
    const { handle, tenantId } = await setup();
    const requests = mockSiteverify(pass(handle));
    const ip = "203.0.113.42";
    for (let i = 0; i < 10; i++) {
      expect((await send(handle, { ip, reason: "" })).status).toBe(400);
    }
    await expectRefused(await send(handle, { ip }), 429, "Too many reports", tenantId);
    expect(requests).toEqual([]);
    expect((await send(handle, { ip: "203.0.113.43" })).status).toBe(303);
    expect((await env.FORM_LIMITER.limit({ key: `other:${ip}` })).success).toBe(true);
  });
});

describe("without Turnstile keys", () => {
  const { TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY } = env;
  afterEach(() => {
    Object.assign(env, { TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY });
  });

  it("turns the form off, says so and stores nothing", async () => {
    const { handle, tenantId } = await setup();
    Object.assign(env, { TURNSTILE_SECRET_KEY: "" });
    const html = await (await visit(handle)).text();
    expect(html).toContain("be sent right now");
    expect(html).not.toContain('name="reason"');
    expect(html).not.toContain("challenges.cloudflare.com");
    await expectRefused(await send(handle), 503, "be sent right now", tenantId);
  });
});

describe("without the signing key", () => {
  const { COOKIE_HMAC_KEY } = env;
  afterEach(() => {
    Object.assign(env, { COOKIE_HMAC_KEY });
  });

  it("is always about the whole page, and says so", async () => {
    const { handle } = await setup();
    Object.assign(env, { COOKIE_HMAC_KEY: "" });
    const html = await (await visit(handle, "/report?resource=guide")).text();
    expect(html).toContain("Report this page");
    expect(targetIn(html)).toBeUndefined();
  });
});

describe("reports", () => {
  const report = { reason: "spam", details: DETAILS } as const;

  it("outlive their resource, detached, with its title at deletion", async () => {
    const a = await setup();
    const second = await createResource(a.scope, db, { title: "Second" });
    for (const resourceId of [a.resourceId, second.id, null]) {
      await saveReport(a.scope, db, { ...report, resourceId });
    }
    await updateResource(a.scope, db, a.resourceId, { title: "Renamed" });
    expect(await deleteResource(a.scope, db, a.resourceId)).toMatchObject({ id: a.resourceId });
    expect(await reportsOf(a.tenantId)).toMatchObject([
      { ...report, resourceId: null, resourceTitle: "Renamed", status: "open" },
      { resourceId: second.id, resourceTitle: null },
      { resourceId: null, resourceTitle: null },
    ]);
  });

  it("are untouched by another workspace's delete", async () => {
    const a = await setup();
    const b = await setup();
    await saveReport(a.scope, db, { ...report, resourceId: a.resourceId });
    const before = await reportsOf(a.tenantId);
    expect(await deleteResource(b.scope, db, a.resourceId)).toBeUndefined();
    expect(await reportsOf(a.tenantId)).toEqual(before);
    expect(before).toMatchObject([{ resourceId: a.resourceId }]);
  });

  it("accept only known reasons and statuses, even in raw SQL", async () => {
    const { tenantId } = await setup();
    const insert = (reason: string, status: string) =>
      env.DB.prepare("INSERT INTO reports (id, tenant_id, reason, status) VALUES (?, ?, ?, ?)")
        .bind(crypto.randomUUID(), tenantId, reason, status)
        .run();
    for (const reason of REPORT_REASONS) await insert(reason, "open");
    for (const status of REPORT_STATUSES) await insert("other", status);
    await expect(insert("rude", "open")).rejects.toThrow("reports_reason");
    await expect(insert("spam", "closed")).rejects.toThrow("reports_status");
  });
});
