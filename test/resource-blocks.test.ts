import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { normalizeLegacyBlocks } from "~/lib/blocks";
import { clientAction, SAVE_UNREACHABLE } from "~/routes/resource";
import { getDb } from "~/server/db/client";
import {
  type Block,
  BLOCKS_MAX_BYTES,
  BLOCKS_MAX_DEPTH,
  blocksSchema,
  resources,
  tenants,
  users,
} from "~/server/db/schema";
import { createResource, setResourceBlocks } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { createTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";

const db = getDb(env.DB);
const APP = "http://app.localhost";

// Shapes as BlockNote's `editor.document` serializes them.
const paragraph = (id: string, text = "Hello"): Block => ({
  id,
  type: "paragraph",
  props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
  content: [{ type: "text", text, styles: { bold: true } }],
  children: [],
});
const doc: Block[] = [
  { ...paragraph("a"), children: [paragraph("a1")] },
  {
    id: "b",
    type: "heading",
    props: { level: 2, isToggleable: false },
    content: [{ type: "link", href: "https://example.com", content: [] }],
    children: [],
  },
  { id: "c", type: "image", props: { gated: false, url: "", alt: "" }, children: [] },
  {
    id: "d",
    type: "table",
    props: {},
    content: { type: "tableContent", columnWidths: [null], rows: [] },
    children: [],
  },
];
// A chain of blocks, each the only child of the one before.
const nested = (depth: number): Block =>
  depth === 1 ? paragraph("n") : { ...paragraph(`n${depth}`), children: [nested(depth - 1)] };
const oversize = () =>
  Array.from({ length: 300 }, (_, i) => paragraph(`p${i}`, "x".repeat(BLOCKS_MAX_BYTES / 300)));

describe("blocks JSON", () => {
  it("accepts BlockNote documents", () => {
    expect(blocksSchema.parse(doc)).toEqual(doc);
    expect(blocksSchema.parse([])).toEqual([]);
    expect(blocksSchema.safeParse([nested(BLOCKS_MAX_DEPTH)]).success).toBe(true);
  });

  it("rejects junk", () => {
    const p = paragraph("x");
    const accepted = [
      {},
      "text",
      [null],
      ["text"],
      [{ type: "paragraph" }],
      [{ ...p, id: "" }],
      [{ ...p, type: "<script>" }],
      [{ ...p, extra: true }],
      [{ ...p, props: { nested: { a: 1 } } }],
      [{ ...p, content: "text" }],
      [{ ...p, content: [{ text: "no type" }] }],
      [{ ...p, content: { type: "other" } }],
      [{ ...p, children: [{}] }],
      [nested(BLOCKS_MAX_DEPTH + 1)],
    ].filter((bad) => blocksSchema.safeParse(bad).success);
    expect(accepted).toEqual([]);
  });

  it("refuses BlockNote's own image props until the editor normalizes them", () => {
    const legacy: Block = {
      id: "c",
      type: "image",
      props: { url: "", previewWidth: 512 },
      children: [],
    };
    expect(blocksSchema.safeParse([legacy]).success).toBe(false);
    expect(blocksSchema.parse(normalizeLegacyBlocks([legacy]))).toEqual([
      { ...legacy, props: { gated: false, url: "", alt: "" } },
    ]);
  });

  it("rejects documents over 256 KB", () => {
    const blocks = oversize();
    expect(JSON.stringify(blocks).length).toBeGreaterThan(BLOCKS_MAX_BYTES);
    expect(blocksSchema.safeParse(blocks).success).toBe(false);
  });
});

async function workspace() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `b-${user.id.slice(-12)}`;
  const tenant = await createTenant(
    { db, kv: env.KV },
    { ownerUserId: user.id, handle, displayName: "C" },
  );
  const cookie = (await startSession(db, user.id)).split(";")[0];
  const scope = tenantScope(tenant.id);
  const resource = await createResource(scope, db, { title: "My Guide" });
  return { tenantId: tenant.id, scope, cookie, resource };
}

const save = (id: string, cookie: string, blocks: string) => {
  const body = new FormData();
  body.append("intent", "save-blocks");
  body.append("blocks", blocks);
  return exports.default.fetch(`${APP}/resources/${id}`, {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: cookie },
    body,
  });
};
const blocksOf = async (id: string) =>
  (await db.select().from(resources).where(eq(resources.id, id)))[0]?.blocks;

describe("save-blocks", () => {
  it("saves the document and leaves the other fields alone", async () => {
    const { cookie, resource } = await workspace();
    const res = await save(resource.id, cookie, JSON.stringify(doc));
    expect(res.status).toBe(200);
    expect(await blocksOf(resource.id)).toEqual(doc);
    const row = (await db.select().from(resources).where(eq(resources.id, resource.id)))[0];
    expect(row).toMatchObject({ title: "My Guide", slug: "my-guide", status: "draft" });
    // The server renders a placeholder; BlockNote loads in the browser.
    const page = await exports.default.fetch(`${APP}/resources/${resource.id}`, {
      headers: { Cookie: cookie },
    });
    expect(await page.text()).toContain("Loading editor…");
  });

  it("refuses junk with 400 and oversize content with 413, saving nothing", async () => {
    const { cookie, resource } = await workspace();
    for (const bad of ["", "not json", "{}", JSON.stringify([{ type: "paragraph" }])]) {
      const res = await save(resource.id, cookie, bad);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("The content is not valid editor content.");
    }
    const res = await save(resource.id, cookie, JSON.stringify(oversize()));
    expect(res.status).toBe(413);
    expect(await res.text()).toContain("The content is larger than 256 KB.");
    expect(await blocksOf(resource.id)).toEqual([]);
  });

  it("404s on another tenant's resource and leaves it unchanged", async () => {
    const mine = await workspace();
    const other = await workspace();
    expect((await save(other.resource.id, mine.cookie, JSON.stringify(doc))).status).toBe(404);
    expect(await blocksOf(other.resource.id)).toEqual([]);
    // The repo function is scoped too.
    expect(await setResourceBlocks(mine.scope, db, other.resource.id, doc)).toBeUndefined();
    expect(await blocksOf(other.resource.id)).toEqual([]);
  });

  it("is refused with 403 unless the workspace is active", async () => {
    for (const status of ["suspended", "deleted"] as const) {
      const { cookie, tenantId, resource } = await workspace();
      await db.update(tenants).set({ status }).where(eq(tenants.id, tenantId));
      const res = await save(resource.id, cookie, JSON.stringify(doc));
      expect(res.status).toBe(403);
      expect(await res.text()).toContain(
        `This workspace is ${status}, so its resources cannot be changed.`,
      );
      expect(await blocksOf(resource.id)).toEqual([]);
    }
  });
});

const offline = () => Promise.reject(new TypeError("Failed to fetch"));
const args = (intent: string, serverAction: () => Promise<unknown>) => {
  const body = new FormData();
  body.append("intent", intent);
  body.append("blocks", "[]");
  const request = new Request(`${APP}/resources/x`, { method: "POST", body });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- clientAction reads only these
  return { request, serverAction } as unknown as Parameters<typeof clientAction>[0];
};

describe("save-blocks in the browser", () => {
  const unreachable = {
    saved: false,
    errors: { blocks: SAVE_UNREACHABLE },
    values: null,
    gateEdit: null,
  };

  it("answers a resource deleted mid-session with a failed save, not a thrown 404", async () => {
    const { cookie, resource } = await workspace();
    await db.delete(resources).where(eq(resources.id, resource.id));
    // The router throws when the action answers with a thrown 404.
    const serverAction = async () => {
      const res = await save(resource.id, cookie, JSON.stringify(doc));
      expect(res.status).toBe(404);
      throw res;
    };
    expect(await clientAction(args("save-blocks", serverAction))).toEqual(unreachable);
  });

  it("answers network failures with a failed save and leaves other intents alone", async () => {
    expect(await clientAction(args("save-blocks", offline))).toEqual(unreachable);
    await expect(clientAction(args("save", offline))).rejects.toThrow("Failed to fetch");
    const ok = { saved: true };
    expect(await clientAction(args("save-blocks", () => Promise.resolve(ok)))).toBe(ok);
  });
});
