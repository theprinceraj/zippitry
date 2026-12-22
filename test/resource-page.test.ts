import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/client";
import { uuidv7 } from "~/server/db/ids";
import { resources, tenants, users } from "~/server/db/schema";
import { IMAGE_MAX_BYTES } from "~/server/images";
import { createResource, SlugTakenError, updateResource } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const APP = "http://app.localhost";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
function image(magic: number[], size = 256) {
  const bytes = new Uint8Array(size);
  bytes.set(magic);
  return new File([bytes], "cover.png", { type: "image/png" });
}

async function workspace() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `r-${user.id.slice(-12)}`;
  const tenant = await createTenant(ctx, { ownerUserId: user.id, handle, displayName: "C" });
  const cookie = (await startSession(db, user.id)).split(";")[0];
  const scope = tenantScope(tenant.id);
  const resource = await createResource(scope, db, { title: "My Guide" });
  return { tenantId: tenant.id, scope, cookie, resource };
}

const page = (id: string, cookie: string) =>
  exports.default.fetch(`${APP}/resources/${id}`, {
    redirect: "manual",
    headers: { Cookie: cookie },
  });

function post(id: string, cookie: string, fields: Record<string, string | File>) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  return exports.default.fetch(`${APP}/resources/${id}`, {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: cookie },
    body,
  });
}

const rowOf = async (id: string) =>
  (await db.select().from(resources).where(eq(resources.id, id)))[0];

// A full, valid edit form; tests override single fields.
const edit = (overrides: Record<string, string> = {}) => ({
  intent: "save",
  title: "My Guide",
  summary: "",
  slug: "my-guide",
  sort: "0",
  ...overrides,
});

describe("/resources/:id access", () => {
  it("is linked from the dashboard and shows the resource", async () => {
    const { cookie, resource } = await workspace();
    const dashboard = await exports.default.fetch(`${APP}/`, { headers: { Cookie: cookie } });
    expect(await dashboard.text()).toContain(`href="/resources/${resource.id}"`);
    const res = await page(resource.id, cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('value="my-guide"');
    // Outside the form's element, so they are saved only through its id.
    expect(html).toMatch(/<form[^>]*id="details"/);
    for (const name of ["slug", "sort", "featured"]) {
      expect(html).toMatch(new RegExp(`<input[^>]*form="details"[^>]*name="${name}"`));
    }
    expect(html).toContain("Publish");
  });

  it("404s on another tenant's resource or an unknown id, for view, edit and delete", async () => {
    const mine = await workspace();
    const other = await workspace();
    for (const id of [other.resource.id, uuidv7(), "not-an-id"]) {
      expect((await page(id, mine.cookie)).status).toBe(404);
      expect((await post(id, mine.cookie, edit({ title: "Stolen" }))).status).toBe(404);
      expect((await post(id, mine.cookie, { intent: "publish" })).status).toBe(404);
      expect((await post(id, mine.cookie, { intent: "delete" })).status).toBe(404);
    }
    expect(await rowOf(other.resource.id)).toMatchObject({ title: "My Guide", status: "draft" });
  });

  it("sends signed-out visitors to /login and is a 404 off app.<root>", async () => {
    const { cookie, resource } = await workspace();
    const res = await exports.default.fetch(`${APP}/resources/${resource.id}`, {
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
    const off = await exports.default.fetch(`http://localhost/resources/${resource.id}`, {
      headers: { Cookie: cookie },
    });
    expect(off.status).toBe(404);
  });
});

describe("/resources/:id edit", () => {
  it("saves title, summary, slug, featured and order, ignoring other fields", async () => {
    const { cookie, resource } = await workspace();
    const res = await post(
      resource.id,
      cookie,
      edit({
        title: " New​ Title ",
        summary: " A short summary ",
        slug: " Better-Slug ",
        featured: "on",
        sort: "12",
        status: "published",
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Saved.");
    expect(await rowOf(resource.id)).toMatchObject({
      title: "New Title",
      summary: "A short summary",
      slug: "better-slug",
      featured: true,
      sort: 12,
      status: "draft",
    });
    // An emptied summary is NULL and an unchecked box clears featured.
    const emptied = await post(resource.id, cookie, edit());
    expect(await rowOf(resource.id)).toMatchObject({ summary: null, featured: false, sort: 0 });
    // At the top and beside both Save buttons.
    expect((await emptied.text()).split(">Saved.<")).toHaveLength(4);
  });

  it("shows inline errors and saves nothing for invalid fields", async () => {
    const { cookie, resource } = await workspace();
    for (const [field, value, message] of [
      ["title", "​ ", "Enter a title."],
      ["title", "t".repeat(121), "Use at most 120 characters."],
      ["summary", "s".repeat(301), "Use at most 300 characters."],
      ["slug", "a--b", "Use lowercase letters and digits, joined by single hyphens."],
      ["slug", "x".repeat(61), "Use at most 60 characters."],
      ["sort", "-1", "Use a whole number from 0 to 9999."],
      ["sort", "10000", "Use a whole number from 0 to 9999."],
      ["sort", "1.5", "Use a whole number from 0 to 9999."],
    ]) {
      const res = await post(resource.id, cookie, edit({ [field]: value }));
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toContain(message);
      expect(html).toContain('aria-invalid="true"');
    }
    expect(await rowOf(resource.id)).toMatchObject({ title: "My Guide", slug: "my-guide" });
  });

  it("saves nothing for a missing or unknown intent", async () => {
    const { cookie, resource } = await workspace();
    for (const intent of ["", "sav", "SAVE"]) {
      const res = await post(resource.id, cookie, edit({ intent, title: "Changed" }));
      expect(res.status).toBe(400);
    }
    expect((await rowOf(resource.id)).title).not.toBe("Changed");
  });

  it("refuses a slug another of the tenant's resources uses, inline", async () => {
    const { cookie, scope, resource } = await workspace();
    await createResource(scope, db, { title: "Taken" });
    const res = await post(resource.id, cookie, edit({ slug: "taken" }));
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toContain("Another of your resources uses that slug.");
    // Beside both Save buttons, as the field can be off screen.
    expect(html.split("Not saved. Check the slug.")).toHaveLength(3);
    expect((await rowOf(resource.id)).slug).toBe("my-guide");
    // Another tenant's slug is free to use.
    const other = await workspace();
    await createResource(other.scope, db, { title: "Free" });
    expect((await post(resource.id, cookie, edit({ slug: "free" }))).status).toBe(200);
  });

  it("lets the UNIQUE index decide racing slug changes", async () => {
    const { scope } = await workspace();
    const a = await createResource(scope, db, { title: "A" });
    const b = await createResource(scope, db, { title: "B" });
    const results = await Promise.allSettled([
      updateResource(scope, db, a.id, { slug: "same" }),
      updateResource(scope, db, b.id, { slug: "same" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected");
    expect(rejected?.status === "rejected" && rejected.reason).toBeInstanceOf(SlugTakenError);
  });
});

describe("/resources/:id publish", () => {
  it("toggles draft and published", async () => {
    const { cookie, resource } = await workspace();
    expect((await post(resource.id, cookie, { intent: "publish" })).status).toBe(200);
    expect((await rowOf(resource.id)).status).toBe("published");
    expect(await (await page(resource.id, cookie)).text()).toContain("Unpublish");
    expect((await post(resource.id, cookie, { intent: "unpublish" })).status).toBe(200);
    expect((await rowOf(resource.id)).status).toBe("draft");
  });

  it("cannot publish or unpublish a suspended resource, and says so", async () => {
    const { cookie, resource } = await workspace();
    await db.update(resources).set({ status: "suspended" }).where(eq(resources.id, resource.id));
    for (const intent of ["publish", "unpublish"]) {
      const res = await post(resource.id, cookie, { intent });
      expect(res.status).toBe(409);
      expect(await res.text()).toContain("This resource is suspended by Zippitry");
    }
    expect((await rowOf(resource.id)).status).toBe("suspended");
    const html = await (await page(resource.id, cookie)).text();
    expect(html).toContain("so it cannot be published or deleted.");
    expect(html).not.toContain('value="publish"');
  });
});

describe("/resources/:id cover", () => {
  it("uploads, replaces (deleting the old object) and removes the cover", async () => {
    const { cookie, tenantId, resource } = await workspace();
    expect((await post(resource.id, cookie, { intent: "cover", cover: image(PNG) })).status).toBe(
      200,
    );
    const first = (await rowOf(resource.id)).coverKey!;
    expect(first).toMatch(new RegExp(`^tenants/${tenantId}/cover/[0-9a-f]{32}\\.png$`));
    expect(await env.IMAGES_BUCKET.head(first)).not.toBeNull();
    expect(await (await page(resource.id, cookie)).text()).toContain(`src="/_img/${first}"`);

    await post(resource.id, cookie, { intent: "cover", cover: image(JPEG) });
    const second = (await rowOf(resource.id)).coverKey!;
    expect(second).toMatch(/\.jpg$/);
    expect(await env.IMAGES_BUCKET.head(second)).not.toBeNull();
    expect(await env.IMAGES_BUCKET.head(first)).toBeNull();

    expect((await post(resource.id, cookie, { intent: "remove-cover" })).status).toBe(200);
    expect((await rowOf(resource.id)).coverKey).toBeNull();
    expect(await env.IMAGES_BUCKET.head(second)).toBeNull();
  });

  it("refuses a disguised or oversize file and keeps the current cover", async () => {
    const { cookie, resource } = await workspace();
    await post(resource.id, cookie, { intent: "cover", cover: image(PNG) });
    const key = (await rowOf(resource.id)).coverKey;
    const disguised = await post(resource.id, cookie, {
      intent: "cover",
      cover: new File(["%PDF-1.7"], "a.png", { type: "image/png" }),
    });
    expect(disguised.status).toBe(400);
    expect(await disguised.text()).toContain("Use a PNG, JPEG or WebP image.");
    const oversize = await post(resource.id, cookie, {
      intent: "cover",
      cover: image(PNG, IMAGE_MAX_BYTES + 1),
    });
    expect(oversize.status).toBe(400);
    const huge = await post(resource.id, cookie, {
      intent: "cover",
      cover: image(PNG, 2 * IMAGE_MAX_BYTES),
    });
    expect(huge.status).toBe(413);
    expect((await rowOf(resource.id)).coverKey).toBe(key);
  });
});

describe("/resources/:id delete", () => {
  it("deletes the row and its cover object, then returns to the dashboard", async () => {
    const { cookie, resource } = await workspace();
    await post(resource.id, cookie, { intent: "cover", cover: image(PNG) });
    const key = (await rowOf(resource.id)).coverKey!;
    expect(await (await page(resource.id, cookie)).text()).toContain("Yes, delete it");

    const res = await post(resource.id, cookie, { intent: "delete" });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");
    expect(await rowOf(resource.id)).toBeUndefined();
    expect(await env.IMAGES_BUCKET.head(key)).toBeNull();
    expect((await page(resource.id, cookie)).status).toBe(404);
  });
});

describe("/resources/:id in a workspace that is not active", () => {
  it("refuses every change with 403 and shows the page read-only", async () => {
    for (const status of ["suspended", "deleted"] as const) {
      const { cookie, tenantId, resource } = await workspace();
      await db.update(tenants).set({ status }).where(eq(tenants.id, tenantId));
      for (const fields of [
        edit({ title: "Changed" }),
        { intent: "publish" },
        { intent: "delete" },
        { intent: "cover", cover: image(PNG) },
        { intent: "remove-cover" },
      ] as Record<string, string | File>[]) {
        const res = await post(resource.id, cookie, fields);
        expect(res.status).toBe(403);
        expect(await res.text()).toContain(
          `This workspace is ${status}, so its resources cannot be changed.`,
        );
      }
      expect(await rowOf(resource.id)).toMatchObject({
        title: "My Guide",
        status: "draft",
        coverKey: null,
      });
      const listed = await env.IMAGES_BUCKET.list({ prefix: `tenants/${tenantId}/` });
      expect(listed.objects).toHaveLength(0);
      expect(await (await page(resource.id, cookie)).text()).toContain("<fieldset disabled");
    }
  });
});
