// The database refuses a child row whose resource is another tenant's (SPEC §5, #145), even when the
// caller skipped the check.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/client";
import { uuidv7 } from "~/server/db/ids";
import { files, leads, reports, resourcePosts, tenants, users } from "~/server/db/schema";
import { createFile, reserveFile } from "~/server/repo/files";
import { saveLead } from "~/server/repo/leads";
import { saveReport } from "~/server/repo/reports";
import { addResourcePost } from "~/server/repo/resource-posts";
import { createResource } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";

const db = getDb(env.DB);

async function workspace() {
  const [user] = await db.insert(users).values({}).returning();
  const [tenant] = await db
    .insert(tenants)
    .values({ ownerUserId: user.id, handle: `fk-${user.id.slice(-12)}`, displayName: "F" })
    .returning();
  const scope = tenantScope(tenant.id);
  return { scope, resource: await createResource(scope, db, { title: "R" }) };
}
const file = (resourceId: string) => {
  const id = uuidv7();
  return { id, resourceId, objectKey: id, name: "a.pdf", size: 1, mime: "", uploadId: null };
};
const post = () => ({ platform: "x" as const, postId: uuidv7(), url: "https://x.com/a/status/1" });
const report = { reason: "spam" as const, details: null };
const trial = { location: "trial" as const, quota: 100 };

describe("a resource of another tenant", () => {
  it("is refused by every insert helper, which take the tenant's own", async () => {
    const mine = await workspace();
    const theirs = await workspace();
    const inserts: Record<string, (resourceId: string) => Promise<unknown>> = {
      saveLead: (id) => saveLead(mine.scope, db, id, "a@example.com"),
      addResourcePost: (id) => addResourcePost(mine.scope, db, id, post()),
      saveReport: (id) => saveReport(mine.scope, db, { ...report, resourceId: id }),
      reserveFile: (id) => reserveFile(mine.scope, db, file(id), trial),
      createFile: (id) => createFile(mine.scope, db, file(id)),
    };
    const tables = [leads, resourcePosts, reports, files];
    const count = async () => (await Promise.all(tables.map((t) => db.$count(t)))).join();
    const before = await count();
    for (const insert of Object.values(inserts)) {
      await expect(insert(theirs.resource.id)).rejects.toThrow(
        /Saving a (lead|report) failed|Failed query|FOREIGN KEY constraint failed/,
      );
    }
    expect(await count()).toBe(before);
    for (const insert of Object.values(inserts)) await insert(mine.resource.id);
    // A report of the whole page names no resource.
    await saveReport(mine.scope, db, { ...report, resourceId: null });
  });
});

describe("migration 0019", () => {
  it("rebuilds the child tables with rows in them, and keeps every row", async () => {
    const { scope, resource } = await workspace();
    await saveLead(scope, db, resource.id, "kept@example.com");
    await addResourcePost(scope, db, resource.id, post());
    await saveReport(scope, db, { ...report, resourceId: resource.id });
    await createFile(scope, db, file(resource.id));
    const rows = () =>
      Promise.all([
        db.select().from(leads),
        db.select().from(resourcePosts),
        db.select().from(reports),
        db.select().from(files),
      ]);
    const before = await rows();
    const migration = env.TEST_MIGRATIONS.find(({ name }) => name.startsWith("0019_"));
    if (!migration) throw new Error("migration 0019 not found");
    await env.DB.prepare("DROP INDEX resources_tenant_id_unique").run();
    await env.DB.batch(migration.queries.map((query) => env.DB.prepare(query)));
    expect(await rows()).toEqual(before);
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
