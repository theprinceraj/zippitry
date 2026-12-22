import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { handleFromXUsername, handleProblem } from "~/lib/handle";
import { creatorSiteUrl, siteContext } from "~/lib/site";
import { action } from "~/routes/onboarding";
import { getDb } from "~/server/db/client";
import { authAccounts, tenants, users } from "~/server/db/schema";
import { createTenant, findTenantByHandle, TenantConflictError } from "~/server/repo/tenants";
import { findXUsername } from "~/server/repo/users";
import { startSession, tenantContext, userContext } from "~/server/session";

import { handleCacheEntry } from "./handle-cache";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const APP = "http://app.localhost";

async function signIn(values: { name?: string; xUsername?: string } = {}) {
  const [user] = await db.insert(users).values({ name: values.name }).returning();
  if (values.xUsername) {
    await db.insert(authAccounts).values({
      userId: user.id,
      provider: "x",
      providerUserId: `x-${user.id}`,
      username: values.xUsername,
    });
  }
  const cookie = await startSession(db, user.id);
  return { user, cookie: cookie.split(";")[0] };
}

function fetchApp(path: string, cookie?: string, form?: Record<string, string>) {
  const headers = new Headers(cookie ? { Cookie: cookie } : {});
  return exports.default.fetch(`${APP}${path}`, {
    redirect: "manual",
    headers,
    ...(form && { method: "POST", body: new URLSearchParams(form) }),
  });
}

const tenantOf = async (userId: string) =>
  (await db.select().from(tenants).where(eq(tenants.ownerUserId, userId)))[0];

describe("handle rules", () => {
  it("explains invalid and reserved handles and accepts valid ones", () => {
    expect(handleProblem("ab")).toBe("Use 3 to 30 characters.");
    expect(handleProblem("a".repeat(31))).toBe("Use 3 to 30 characters.");
    for (const bad of ["-abc", "abc-", "ab_c", "Abc", "a.bc"]) {
      expect(handleProblem(bad)).toMatch(/^Use lowercase letters/);
    }
    expect(handleProblem("admin")).toBe("That handle is reserved.");
    expect(handleProblem("app")).toBe("That handle is reserved.");
    expect(handleProblem("shara-k9")).toBeNull();
    // Encoded labels (`xn--` punycode) would show as look-alike characters in a browser.
    for (const bad of ["xn--80ak6aa92e", "ab--cd", "a1--b"]) {
      expect(handleProblem(bad)).toBe("The 3rd and 4th characters cannot both be hyphens.");
    }
    expect(handleProblem("a--b")).toBeNull();
    expect(handleProblem("abc--d")).toBeNull();
    expect(handleProblem("abc\0")).toMatch(/^Use lowercase letters/);
  });

  it("turns an X username into a handle suggestion", () => {
    expect(handleFromXUsername("Shara_Dev")).toBe("shara-dev");
    expect(handleFromXUsername("_x_")).toBe("-x-");
  });

  it("builds the creator site URL from the root domain and the request", () => {
    expect(creatorSiteUrl("http://app.localhost:5173/x?y", "localhost", "shara")).toBe(
      "http://shara.localhost:5173/",
    );
    expect(creatorSiteUrl("https://app.zippitry.com/", "zippitry.com.", "shara")).toBe(
      "https://shara.zippitry.com/",
    );
  });
});

describe("/onboarding", () => {
  it("sends signed-out visitors to /login and is a 404 off app.<root>", async () => {
    const res = await fetchApp("/onboarding");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/login?redirectTo=%2Fonboarding");
    expect((await exports.default.fetch("http://localhost/onboarding")).status).toBe(404);
  });

  it("prefills the handle from the X username and the display name from the user", async () => {
    const { cookie } = await signIn({ name: "Shara K", xUsername: "Shara_K" });
    const res = await fetchApp("/onboarding", cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('value="shara-k"');
    expect(html).toContain('value="Shara K"');
  });

  it("prefills the name typed on the homepage, before the X username", async () => {
    const { cookie } = await signIn({ name: "Shara K", xUsername: "Shara_K" });
    const html = await (await fetchApp("/onboarding?handle=%20Mara%20", cookie)).text();
    expect(html).toContain('value="mara"');
    expect(html).not.toContain('value="shara-k"');
    const crafted = `"><script>x</script>${"a".repeat(50)}`;
    const res = await fetchApp(`/onboarding?handle=${encodeURIComponent(crafted)}`, cookie);
    const page = await res.text();
    expect(page).not.toContain("<script>x");
    // Cut to 30 characters, escaped.
    expect(page).toContain(`value="&quot;&gt;&lt;script&gt;x&lt;/script&gt;${"a".repeat(10)}"`);
  });

  it("carries the homepage name through /login, unless redirectTo is set", async () => {
    const hidden = async (path: string) =>
      (await (await fetchApp(path)).text()).match(/name="redirectTo" value="([^"]*)"/)?.[1];
    expect(await hidden("/login?handle=Mara")).toBe("/onboarding?handle=mara");
    expect(await hidden("/login?handle=a%26b%3Dc")).toBe("/onboarding?handle=a%26b%3Dc");
    expect(await hidden("/login?handle=")).toBe("/");
    // The cut at 30 must not split the emoji.
    const split = `/login?handle=${"a".repeat(29)}%F0%9F%98%80b`;
    expect(await hidden(split)).toBe(`/onboarding?handle=${"a".repeat(29)}%F0%9F%98%80`);
    expect(await hidden("/login?handle=mara&redirectTo=%2Fleads")).toBe("/leads");
    const { user, cookie } = await signIn({ name: "Has page" });
    const fresh = await fetchApp("/login?handle=mara", cookie);
    expect(fresh.headers.get("Location")).toBe("/onboarding?handle=mara");
    await createTenant(ctx, { ownerUserId: user.id, handle: "has-page", displayName: "H" });
    const res = await fetchApp("/onboarding?handle=mara", cookie);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");
  });

  it("prefills an invalid X-derived handle without showing an error until submit", async () => {
    const { cookie } = await signIn({ name: "Jo", xUsername: "jo" });
    const html = await (await fetchApp("/onboarding", cookie)).text();
    expect(html).toContain('value="jo"');
    expect(html).not.toContain("aria-invalid");
    const submit = await fetchApp("/onboarding", cookie, { handle: "jo", displayName: "Jo" });
    expect(submit.status).toBe(400);
    expect(await submit.text()).toContain("Use 3 to 30 characters.");
  });

  it("leaves the handle empty without an X account", async () => {
    const { cookie } = await signIn({ name: "Google Only" });
    const html = await (await fetchApp("/onboarding", cookie)).text();
    expect(/<input[^>]*name="handle"[^>]*>/.exec(html)?.[0]).toContain('value=""');
  });

  it("rejects invalid, reserved and empty input inline, creating nothing", async () => {
    const { user, cookie } = await signIn({ name: "Shara" });
    const cases = [
      [{ handle: "bad_handle", displayName: "Shara" }, "Use lowercase letters"],
      [{ handle: "support", displayName: "Shara" }, "That handle is reserved."],
      [{ handle: "fine-handle", displayName: "  " }, "Enter a display name."],
      [{ handle: "fine-handle", displayName: "x".repeat(81) }, "Use at most 80 characters."],
    ] as const;
    for (const [form, message] of cases) {
      const res = await fetchApp("/onboarding", cookie, form);
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toContain(message);
      expect(html).toContain('aria-invalid="true"');
    }
    expect(await tenantOf(user.id)).toBeUndefined();
  });

  it("rejects a handle someone else owns with an inline error", async () => {
    const other = await signIn();
    await createTenant(ctx, { ownerUserId: other.user.id, handle: "taken", displayName: "T" });
    const { user, cookie } = await signIn({ name: "Shara" });
    const res = await fetchApp("/onboarding", cookie, { handle: "Taken", displayName: "Shara" });
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toContain("That handle is taken.");
    expect(html).toContain('value="taken"');
    expect(await tenantOf(user.id)).toBeUndefined();
  });

  it("creates the workspace, clears the unknown-handle cache and opens the dashboard", async () => {
    expect(await findTenantByHandle(ctx, "new-creator")).toBeNull();
    await handleCacheEntry("new-creator"); // cached as unknown
    const { user, cookie } = await signIn({ name: "New Creator" });
    const res = await fetchApp("/onboarding", cookie, {
      handle: " New-Creator ",
      displayName: " New Creator ",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");

    expect(await tenantOf(user.id)).toMatchObject({
      handle: "new-creator",
      displayName: "New Creator",
      status: "active",
      storageMode: "trial",
    });
    expect(await findTenantByHandle(ctx, "new-creator")).toMatchObject({ status: "active" });

    const home = await fetchApp("/", cookie);
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).toContain('href="http://new-creator.localhost/"');
    expect(html).toContain("new-creator");

    // Onboarding is over: both its page and its form go to the dashboard.
    for (const again of [
      await fetchApp("/onboarding", cookie),
      await fetchApp("/onboarding", cookie, { handle: "second-one", displayName: "S" }),
    ]) {
      expect(again.status).toBe(302);
      expect(again.headers.get("Location")).toBe("/");
    }
    expect((await tenantOf(user.id)).handle).toBe("new-creator");
  });
});

// The Worker loaded the session before the other request's insert committed: the context
// still says "no workspace", so only the database knows.
function staleContext(user: typeof users.$inferSelect) {
  const context = new RouterContextProvider();
  context.set(siteContext, { kind: "dashboard" });
  context.set(userContext, user);
  context.set(tenantContext, null);
  return context;
}
const submit = (user: typeof users.$inferSelect, form: Record<string, string>) => {
  const url = new URL(`${APP}/onboarding`);
  const request = new Request(url, { method: "POST", body: new URLSearchParams(form) });
  return action({ request, url, pattern: "/onboarding", params: {}, context: staleContext(user) });
};

describe("onboarding action races", () => {
  it("sends a double submit of the user's own handle to the dashboard", async () => {
    const { user } = await signIn({ name: "Double" });
    await createTenant(ctx, { ownerUserId: user.id, handle: "double-click", displayName: "D" });
    const thrown = await submit(user, { handle: "double-click", displayName: "Double" }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(Response);
    if (!(thrown instanceof Response)) return;
    expect(thrown.status).toBe(302);
    expect(thrown.headers.get("Location")).toBe("/");
  });

  it("still reports a handle taken by someone else when racing", async () => {
    const other = await signIn();
    await createTenant(ctx, { ownerUserId: other.user.id, handle: "race-taken", displayName: "O" });
    const { user } = await signIn({ name: "Late" });
    const result = await submit(user, { handle: "race-taken", displayName: "Late" });
    expect(result).toMatchObject({
      init: { status: 409 },
      data: { errors: { handle: "That handle is taken." } },
    });
  });
});

describe("onboarding input", () => {
  it("strips control and zero-width characters from the display name", async () => {
    const { user, cookie } = await signIn();
    const res = await fetchApp("/onboarding", cookie, {
      handle: "clean-name",
      displayName: "\u200bSha\ufeffra\u202e\u0007 \u{1f469}\u200d\u{1f4bb}",
    });
    expect(res.status).toBe(302);
    // The joiner inside the emoji is kept.
    expect((await tenantOf(user.id)).displayName).toBe("Shara \u{1f469}\u200d\u{1f4bb}");

    const { cookie: blank } = await signIn();
    const empty = await fetchApp("/onboarding", blank, {
      handle: "blank-name",
      displayName: "\u200b\u200b",
    });
    expect(empty.status).toBe(400);
  });

  it("reads the newest live X username", async () => {
    const { user } = await signIn();
    const add = (username: string, createdAt: number, deletedAt?: number) =>
      db.insert(authAccounts).values({
        userId: user.id,
        provider: "x",
        providerUserId: `${username}-${user.id}`,
        username,
        createdAt: new Date(createdAt),
        deletedAt: deletedAt ? new Date(deletedAt) : null,
      });
    await add("older", 1000);
    await add("newer", 2000);
    await add("deleted", 3000, 3001);
    expect(await findXUsername(db, user.id)).toBe("newer");
  });
});

describe("dashboard without a workspace", () => {
  it("redirects a signed-in user to /onboarding", async () => {
    const { cookie } = await signIn();
    const res = await fetchApp("/", cookie);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/onboarding");
  });
});

describe("createTenant conflicts", () => {
  it("turns UNIQUE violations on handle and owner into TenantConflictError", async () => {
    const { user } = await signIn();
    await createTenant(ctx, { ownerUserId: user.id, handle: "race-one", displayName: "R" });

    const second = createTenant(ctx, {
      ownerUserId: user.id,
      handle: "race-two",
      displayName: "R",
    });
    await expect(second).rejects.toThrow(TenantConflictError);
    await expect(second).rejects.toMatchObject({ column: "owner" });

    const other = await signIn();
    const taken = createTenant(ctx, {
      ownerUserId: other.user.id,
      handle: "race-one",
      displayName: "O",
    });
    await expect(taken).rejects.toMatchObject({ column: "handle" });
  });
});
