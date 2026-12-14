import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { handleFromXUsername, handleProblem } from "~/lib/handle";
import { creatorSiteUrl } from "~/lib/site";
import { getDb } from "~/server/db/client";
import { authAccounts, tenants, users } from "~/server/db/schema";
import { createTenant, findTenantByHandle, TenantConflictError } from "~/server/repo/tenants";
import { startSession } from "~/server/session";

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
    expect(await findTenantByHandle(ctx, "new-creator")).toBeNull(); // cached as unknown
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
