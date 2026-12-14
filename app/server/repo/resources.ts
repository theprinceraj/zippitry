import { asc, desc, like } from "drizzle-orm";

import { slugCandidate, slugify } from "../../lib/slug";
import type { Db } from "../db/client";
import { resourceInsertSchema, resources, resourceUpdateSchema } from "../db/schema";
import type { TenantScope } from "./scope";
import { scopedTable } from "./scoped";

const resourceRows = scopedTable(resources, {
  scopeKey: "tenantId",
  insertSchema: resourceInsertSchema,
  updateSchema: resourceUpdateSchema,
});

// The dashboard list (SPEC §8): creator-chosen order first, newest first within it.
export const listResources = (scope: TenantScope, db: Db) =>
  resourceRows.selectFields(
    scope,
    db,
    { id: resources.id, slug: resources.slug, title: resources.title, status: resources.status },
    { orderBy: [asc(resources.sort), desc(resources.createdAt)] },
  );

// Racing creates can pick the same free slug; the UNIQUE index rejects all but one, and the
// others pick again.
const ATTEMPTS = 5;

const isSlugConflict = (error: unknown) => {
  for (let e = error; e instanceof Error; e = e.cause) {
    if (/UNIQUE constraint failed: resources\.tenant_id, resources\.slug/.test(e.message))
      return true;
  }
  return false;
};

// A new draft. Its slug is the title's, or the first free `-2`, `-3`, ... within the tenant.
export async function createResource(scope: TenantScope, db: Db, values: { title: string }) {
  const base = slugify(values.title);
  // Every candidate starts with this prefix: a suffix shortens the base by at most 11 chars,
  // plus one trimmed hyphen. Slugs hold only [a-z0-9-], so LIKE needs no escaping.
  const prefix = base.slice(0, 48);
  for (let attempt = 1; ; attempt++) {
    const taken = new Set(
      (
        await resourceRows.selectFields(
          scope,
          db,
          { slug: resources.slug },
          { where: like(resources.slug, `${prefix}%`) },
        )
      ).map((r) => r.slug),
    );
    let n = 1;
    while (taken.has(slugCandidate(base, n))) n++;
    try {
      const [row] = await resourceRows.insert(scope, db, {
        title: values.title,
        slug: slugCandidate(base, n),
      });
      return row;
    } catch (error) {
      if (attempt >= ATTEMPTS || !isSlugConflict(error)) throw error;
    }
  }
}
