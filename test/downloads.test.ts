import { AwsClient } from "aws4fetch";
import { env, exports } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { BLOCKS_MAX_DEPTH } from "~/lib/blocks";
import { getDb } from "~/server/db/client";
import { files, type Gate, users } from "~/server/db/schema";
import { createFile } from "~/server/repo/files";
import {
  createResource,
  setResourceBlocks,
  setResourceStatus,
  updateResource,
} from "~/server/repo/resources";
import { type TenantScope, tenantScope } from "~/server/repo/scope";
import { createTenant, updateTenant } from "~/server/repo/tenants";
import { startSession } from "~/server/session";
import { unlockCookie } from "~/server/unlock";
import { attachmentDisposition, downloadUrl } from "~/server/uploads";

import { handleCacheEntry } from "./handle-cache";
import { withoutNonce } from "./without-nonce";

const db = getDb(env.DB);
const ctx = { db, kv: env.KV };
const APP = "http://app.localhost";
const GATES: Gate[] = [{ type: "follow", platform: "x", handle: "maker" }];
const NAME = "secret plan.pdf";

async function creator() {
  const [user] = await db.insert(users).values({ name: "Creator" }).returning();
  const handle = `d-${user.id.slice(-12)}`;
  const tenant = await createTenant(ctx, { ownerUserId: user.id, handle, displayName: "Name" });
  const session = (await startSession(db, user.id)).split(";")[0];
  return { handle, tenantId: tenant.id, scope: tenantScope(tenant.id), session };
}
type Creator = Awaited<ReturnType<typeof creator>>;

type TestBlock = {
  id: string;
  type: string;
  props: Record<string, string | boolean>;
  children: TestBlock[];
};
const block = (
  id: string,
  type: string,
  props: TestBlock["props"],
  children: TestBlock[] = [],
): TestBlock => ({ id, type, props, children });
const fileList = (gated: boolean, id = "f") => block(id, "fileList", { gated });

async function resource(
  scope: TenantScope,
  title: string,
  blocks: TestBlock[] = [fileList(true)],
  { gates = GATES, publish = true } = {},
) {
  const row = await createResource(scope, db, { title });
  await setResourceBlocks(scope, db, row.id, blocks, 1);
  await updateResource(scope, db, row.id, { gates });
  if (publish) await setResourceStatus(scope, db, row.id, "published");
  return row;
}

async function addFile(owner: Creator, resourceId: string, name = NAME, ready = true) {
  const id = crypto.randomUUID();
  await createFile(owner.scope, db, {
    id,
    resourceId,
    location: "trial",
    objectKey: `tenants/${owner.tenantId}/files/${id}/${name}`,
    name,
    size: 1536,
    mime: "text/html",
    status: ready ? "ready" : "uploading",
  });
  return id;
}

const cookieFor = async (owner: Creator, resourceId: string) =>
  (await unlockCookie(env, owner.tenantId, [], resourceId))!.split(";")[0];

const visit = (handle: string, path: string, cookie?: string, method = "GET") =>
  exports.default.fetch(`http://${handle}.localhost${path}`, {
    method,
    redirect: "manual",
    headers: cookie ? { Cookie: cookie } : {},
  });

// Status, body and headers of a refusal; every one must look the same. Only the request id, random
// for each request, differs.
async function refusal(res: Response) {
  expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  expect(res.headers.get("Location")).toBeNull();
  const headers = [...res.headers].filter(([name]) => name !== "x-request-id");
  return { status: res.status, body: await res.text(), headers };
}

describe("GET /d/:fileId", () => {
  it("302s an unlocked visitor to a 5-minute presigned GET that downloads", async () => {
    const owner = await creator();
    const row = await resource(owner.scope, "Guide");
    const id = await addFile(owner, row.id);
    const res = await visit(owner.handle, `/d/${id}`, await cookieFor(owner, row.id));
    expect(res.status).toBe(302);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await res.text()).toBe("");
    const location = res.headers.get("Location")!;
    expect(location).not.toContain("+");
    expect(location).not.toContain("test-secret-access-key");
    const url = new URL(location);
    expect(url.origin).toBe("https://testaccount.r2.cloudflarestorage.com");
    expect(url.pathname).toBe(
      `/zippitry-trial-local/tenants/${owner.tenantId}/files/${id}/secret%20plan.pdf`,
    );
    const q = url.searchParams;
    expect(q.get("X-Amz-Expires")).toBe("300");
    expect(q.get("response-content-disposition")).toBe(
      `attachment; filename="secret plan.pdf"; filename*=UTF-8''secret%20plan.pdf`,
    );
    // Not the uploader's text/html.
    expect(q.get("response-content-type")).toBe("application/octet-stream");

    // As R2 checks it: the signature covers the GET and both response overrides.
    const resign = async (change: (url: URL) => void) => {
      const unsigned = new URL(location);
      const datetime = unsigned.searchParams.get("X-Amz-Date")!;
      for (const name of ["Algorithm", "Credential", "Date", "SignedHeaders", "Signature"]) {
        unsigned.searchParams.delete(`X-Amz-${name}`);
      }
      change(unsigned);
      const signed = await new AwsClient({
        accessKeyId: "test-access-key-id",
        secretAccessKey: "test-secret-access-key",
        service: "s3",
        region: "auto",
      }).sign(unsigned, { method: "GET", aws: { signQuery: true, datetime } });
      return new URL(signed.url).searchParams.get("X-Amz-Signature");
    };
    expect(await resign(() => {})).toBe(q.get("X-Amz-Signature"));
    expect(await resign((u) => u.searchParams.set("response-content-type", "text/html"))).not.toBe(
      q.get("X-Amz-Signature"),
    );
  });

  it("refuses without a cookie, and every file it will not serve, with one same answer", async () => {
    const owner = await creator();
    const other = await creator();
    const row = await resource(owner.scope, "Guide");
    const second = await resource(owner.scope, "Second");
    const draft = await resource(owner.scope, "Draft", [fileList(false)], { publish: false });
    const held = await resource(owner.scope, "Held", [fileList(false)]);
    await env.DB.prepare("UPDATE resources SET status = 'suspended' WHERE id = ?")
      .bind(held.id)
      .run();
    const theirs = await resource(other.scope, "Theirs", [fileList(false)]);
    const locked = await addFile(owner, row.id);
    const removed = await addFile(owner, row.id);
    await db.delete(files).where(eq(files.id, removed));
    const migrating = await addFile(owner, row.id);
    await db.update(files).set({ status: "migrating" }).where(eq(files.id, migrating));
    const cookie = await cookieFor(owner, row.id);

    const expected = await refusal(await visit(owner.handle, `/d/${locked}`));
    expect(expected.status).toBe(404);
    expect(expected.body).not.toContain(NAME);
    const tampered = `${cookie.slice(0, -4)}AAAA`;
    const cases: [string, string | undefined][] = [
      [locked, tampered],
      // Unlocking one resource does not unlock another.
      [locked, await cookieFor(owner, second.id)],
      // Another creator's cookie, even one that names this resource.
      [locked, await cookieFor(other, row.id)],
      [await addFile(owner, second.id), cookie],
      [removed, cookie],
      [migrating, cookie],
      [await addFile(owner, row.id, NAME, false), cookie],
      [await addFile(owner, draft.id), await cookieFor(owner, draft.id)],
      [await addFile(owner, held.id), await cookieFor(owner, held.id)],
      [await addFile(other, theirs.id), await cookieFor(owner, theirs.id)],
      [crypto.randomUUID(), cookie],
      ["not-an-id", cookie],
    ];
    for (const [id, sent] of cases) {
      expect(await refusal(await visit(owner.handle, `/d/${id}`, sent))).toEqual(expected);
    }
    expect((await visit(owner.handle, `/d/${locked}`, cookie)).status).toBe(302);
  });

  it("is refused on other hosts, by POST, and for an inactive or unknown workspace", async () => {
    const owner = await creator();
    const row = await resource(owner.scope, "Guide", [fileList(false)]);
    const id = await addFile(owner, row.id);
    const cookie = await cookieFor(owner, row.id);
    expect((await visit(owner.handle, `/d/${id}`)).status).toBe(302);
    // The owner, signed in on the dashboard, included.
    for (const host of [APP, "http://localhost"]) {
      const res = await exports.default.fetch(`${host}/d/${id}`, {
        redirect: "manual",
        headers: { Cookie: `${cookie}; ${owner.session}` },
      });
      expect((await refusal(res)).status).toBe(404);
    }
    expect((await refusal(await visit(owner.handle, `/d/${id}`, cookie, "POST"))).status).toBe(404);
    expect((await refusal(await visit("no-such-one", `/d/${id}`, cookie))).status).toBe(404);
    await updateTenant(owner.scope, ctx, { status: "suspended" });
    expect((await refusal(await visit(owner.handle, `/d/${id}`, cookie))).status).toBe(451);
    await handleCacheEntry(owner.handle);
    await updateTenant(owner.scope, ctx, { status: "deleted" });
    expect((await refusal(await visit(owner.handle, `/d/${id}`, cookie))).status).toBe(404);
  });

  it("never lets React Router's .data form be cached or pass the gate", async () => {
    const owner = await creator();
    const row = await resource(owner.scope, "Guide");
    const id = await addFile(owner, row.id);
    const locked = await visit(owner.handle, `/d/${id}.data`);
    expect(locked.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await locked.text()).not.toContain("r2.cloudflarestorage.com");
    const open = await visit(owner.handle, `/d/${id}.data`, await cookieFor(owner, row.id));
    expect(open.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("answers the .data form of a locked file as it does an unknown one", async () => {
    const owner = await creator();
    const row = await resource(owner.scope, "Guide");
    const id = await addFile(owner, row.id);
    const unknown = await refusal(await visit(owner.handle, `/d/${crypto.randomUUID()}.data`));
    expect(await refusal(await visit(owner.handle, `/d/${id}.data`))).toEqual(unknown);
  });

  it("answers HEAD as it answers GET", async () => {
    const owner = await creator();
    const row = await resource(owner.scope, "Guide");
    const id = await addFile(owner, row.id);
    const unknown = await refusal(
      await visit(owner.handle, `/d/${crypto.randomUUID()}`, undefined, "HEAD"),
    );
    expect(unknown).toMatchObject({ status: 404, body: "" });
    expect(await refusal(await visit(owner.handle, `/d/${id}`, undefined, "HEAD"))).toEqual(
      unknown,
    );
    const open = await visit(owner.handle, `/d/${id}`, await cookieFor(owner, row.id), "HEAD");
    expect(open.status).toBe(302);
    expect(open.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("signs nothing without the R2 keys", async () => {
    const unset = { ...env, TRIAL_R2_SECRET_ACCESS_KEY: undefined };
    const { scope } = await creator();
    const file = { location: "trial", objectKey: "k", name: "n" } as const;
    expect(await downloadUrl(unset, scope, db, file)).toBeNull();
  });
});

// An open list as the last of `depth` nested blocks.
const deep = (depth: number): TestBlock =>
  depth === 1 ? fileList(false) : block(`p${depth}`, "paragraph", {}, [deep(depth - 1)]);
const NEVER = { locked: false, unlocked: false };

describe("what the page shows is what downloads", () => {
  // The page's files and the download agree, for a visitor with and without the unlock.
  const cases: [string, TestBlock[], { locked: boolean; unlocked: boolean }][] = [
    ["a gated list", [fileList(true)], { locked: false, unlocked: true }],
    ["an open list", [fileList(false)], { locked: true, unlocked: true }],
    ["both kinds", [fileList(true), fileList(false, "g")], { locked: true, unlocked: true }],
    ["no list", [block("p", "paragraph", {})], { locked: false, unlocked: false }],
    [
      "an open list inside a gated block",
      [block("p", "paragraph", { gated: true }, [fileList(false)])],
      { locked: false, unlocked: true },
    ],
    [
      "an open list inside a block the page leaves out",
      [block("v", "video", { gated: false, url: "" }, [fileList(false)])],
      { locked: false, unlocked: false },
    ],
    [
      "an open list under an image saved with a link",
      [
        block("i", "image", { gated: false, url: "https://a.example/i.png", alt: "" }, [
          fileList(false),
        ]),
      ],
      { locked: true, unlocked: true },
    ],
    [
      "an open list under an uploaded image",
      [
        block(
          "i",
          "image",
          { gated: false, alt: "", fileId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b" },
          [fileList(false)],
        ),
      ],
      { locked: true, unlocked: true },
    ],
    // Stored data the write schema would refuse: no `gated` flag, and a list nested too deep.
    ["a list without the flag", [block("f", "fileList", {})], { locked: false, unlocked: true }],
    ["an open list past the depth limit", [deep(BLOCKS_MAX_DEPTH + 1)], NEVER],
    ["an open list at the depth limit", [deep(BLOCKS_MAX_DEPTH)], { locked: true, unlocked: true }],
  ];
  it.each(cases)("%s", async (_name, blocks, expected) => {
    const owner = await creator();
    const row = await resource(owner.scope, "Guide", []);
    // Past the write schema, which some of these would not pass.
    await env.DB.prepare("UPDATE resources SET blocks = ? WHERE id = ?")
      .bind(JSON.stringify(blocks), row.id)
      .run();
    const id = await addFile(owner, row.id);
    const cookie = await cookieFor(owner, row.id);
    for (const [sent, shown] of [
      [undefined, expected.locked],
      [cookie, expected.unlocked],
    ] as const) {
      const html = await (await visit(owner.handle, "/r/guide", sent)).text();
      const payload = await (await visit(owner.handle, "/r/guide.data", sent)).text();
      expect(html.includes(`href="/d/${id}"`)).toBe(shown);
      for (const text of [html, payload]) {
        expect(text.includes(NAME)).toBe(shown);
        expect(text.includes(id)).toBe(shown);
      }
      expect((await visit(owner.handle, `/d/${id}`, sent)).status).toBe(shown ? 302 : 404);
    }
  });

  it("keeps a gated list's files, sizes and count out of the locked page", async () => {
    const owner = await creator();
    const row = await resource(owner.scope, "Guide");
    const page = async (path: string) =>
      withoutNonce(await (await visit(owner.handle, path)).text());
    // The same page whether the gated list holds no file or several.
    const empty = [await page("/r/guide"), await page("/r/guide.data")];
    await addFile(owner, row.id);
    await addFile(owner, row.id, "another.zip");
    const full = [await page("/r/guide"), await page("/r/guide.data")];
    expect(full).toEqual(empty);
    expect(full[0]).toContain("data-locked");
    for (const text of full) expect(text).not.toMatch(/1536|1\.5 KB|secret plan|another\.zip/);
  });

  it("shows names and sizes as plain links once unlocked", async () => {
    const owner = await creator();
    const row = await resource(owner.scope, "Guide");
    const id = await addFile(owner, row.id, 'a "b" <c>.txt');
    const res = await visit(owner.handle, "/r/guide", await cookieFor(owner, row.id));
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const html = await res.text();
    expect(html).toMatch(new RegExp(`<a href="/d/${id}"[^>]*>a &quot;b&quot; &lt;c&gt;.txt</a>`));
    expect(html).toContain("1.5 KB");
  });

  it("without gates, an open list downloads and a gated one stays locked", async () => {
    const owner = await creator();
    const open = await resource(owner.scope, "Open", [fileList(false)], { gates: [] });
    const gated = await resource(owner.scope, "Gated", [fileList(true)], { gates: [] });
    expect((await visit(owner.handle, `/d/${await addFile(owner, open.id)}`)).status).toBe(302);
    expect((await visit(owner.handle, `/d/${await addFile(owner, gated.id)}`)).status).toBe(404);
  });

  it("the owner preview shows open files without links, and none of a gated list", async () => {
    const owner = await creator();
    const preview = async (id: string) => {
      const res = await exports.default.fetch(`${APP}/resources/${id}/preview`, {
        headers: { Cookie: owner.session },
      });
      expect(res.status).toBe(200);
      return res.text();
    };
    const open = await resource(owner.scope, "Open", [fileList(false)], { publish: false });
    const openFile = await addFile(owner, open.id);
    const html = await preview(open.id);
    expect(html).toContain(NAME);
    expect(html).not.toContain("/d/");
    // Being the owner opens nothing on the creator host.
    expect((await visit(owner.handle, `/d/${openFile}`, owner.session)).status).toBe(404);
    const gated = await resource(owner.scope, "Gated");
    const gatedFile = await addFile(owner, gated.id);
    expect(await preview(gated.id)).not.toContain(NAME);
    expect((await visit(owner.handle, `/d/${gatedFile}`, owner.session)).status).toBe(404);
  });
});

describe("attachmentDisposition", () => {
  it("keeps quotes, line breaks and unicode from breaking out of the header", () => {
    expect(attachmentDisposition('a"; filename="evil.html')).toBe(
      `attachment; filename="a_; filename=_evil.html"; filename*=UTF-8''a%22%3B%20filename%3D%22evil.html`,
    );
    expect(attachmentDisposition("a\r\nX-Evil: 1\\.txt")).toBe(
      `attachment; filename="a__X-Evil: 1_.txt"; filename*=UTF-8''a%0D%0AX-Evil%3A%201%5C.txt`,
    );
    expect(attachmentDisposition("résumé 100%.pdf")).toBe(
      `attachment; filename="r_sum_ 100_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20100%25.pdf`,
    );
    expect(attachmentDisposition("it's (1)*.txt")).toBe(
      `attachment; filename="it's (1)*.txt"; filename*=UTF-8''it%27s%20%281%29%2A.txt`,
    );
    for (const name of ["日本語.zip", "🎁 gift.zip", 'x"\n\t\0y', "a+b&c=d#e.txt"]) {
      const value = attachmentDisposition(name);
      expect(value).toMatch(/^attachment; filename="[^"\\\r\n]*"; filename\*=UTF-8''[\w.!~%-]+$/);
      expect(decodeURIComponent(value.split("UTF-8''")[1])).toBe(name);
      expect(new Headers({ "Content-Disposition": value }).get("Content-Disposition")).toBe(value);
    }
  });
});
