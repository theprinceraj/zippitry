import {
  and,
  asc,
  desc,
  eq,
  exists,
  getTableColumns,
  inArray,
  isNull,
  like,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";

import { cleanDisplayName } from "../../lib/profile";
import { SLUG_MAX, slugCandidate, slugify } from "../../lib/slug";
import type { Db } from "../db/client";
import {
  type Blocks,
  files,
  resourceInsertSchema,
  leads,
  reports,
  resourcePosts,
  resources,
  resourceUpdateSchema,
  SUSPENDABLE_RESOURCE_STATUSES,
} from "../db/schema";
import { deletionMoves, MEDIA_UNUSED_MS, UPLOAD_GRACE_MS } from "./files";
import { type HandleScope, scopeTenantId, type TenantScope } from "./scope";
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

// The public profile grid (SPEC §8): published resources only, in the dashboard's order.
// `locked` says whether the resource has gates; the gates themselves are not read.
export const publishedResources = (scope: TenantScope | HandleScope, db: Db) =>
  resourceRows.statement(
    scope,
    db,
    {
      id: resources.id,
      slug: resources.slug,
      title: resources.title,
      summary: resources.summary,
      coverKey: resources.coverKey,
      locked: sql<boolean>`json_array_length(${resources.gates}) > 0`.mapWith(Boolean),
    },
    {
      where: eq(resources.status, "published"),
      orderBy: [asc(resources.sort), desc(resources.createdAt)],
    },
  );

// What to offer when a pasted post matches nothing (SPEC §7): the first featured published
// resource in the profile's order, else the first published one; undefined when there is none.
export async function getSuggestedResource(scope: TenantScope, db: Db) {
  const [row] = await resourceRows.selectFields(
    scope,
    db,
    { slug: resources.slug, title: resources.title },
    {
      where: eq(resources.status, "published"),
      orderBy: [desc(resources.featured), asc(resources.sort), desc(resources.createdAt)],
      limit: 1,
    },
  );
  return row;
}

// Racing creates can pick the same free slug; the UNIQUE index rejects all but one, and the
// others pick again.
const ATTEMPTS = 5;
// slugCandidate cuts the base to fit a `-N` suffix (up to 11 chars, for n < 10^10) and then
// may trim one hyphen, so every candidate starts with the base's first SLUG_MAX - 12 chars.
const PREFIX_LENGTH = SLUG_MAX - 12;

export class SlugTakenError extends Error {
  constructor() {
    super("Slug is taken");
  }
}

const isSlugConflict = (error: unknown) => {
  for (let e = error; e instanceof Error; e = e.cause) {
    if (/UNIQUE constraint failed: resources\.tenant_id, resources\.slug/.test(e.message))
      return true;
  }
  return false;
};

// A new draft. Its slug is the title's, or the first free `-2`, `-3`, ... within the tenant.
export async function createResource(scope: TenantScope, db: Db, values: { title: string }) {
  // Cleaned as the write schema stores it, so invisible characters don't split the slug.
  const base = slugify(cleanDisplayName(values.title));
  // Slugs hold only [a-z0-9-], so LIKE needs no escaping.
  const prefix = base.slice(0, PREFIX_LENGTH);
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

// One resource of the scope, or undefined: another tenant's id looks the same as an unknown one.
export async function getResource(scope: TenantScope, db: Db, id: string) {
  const [row] = await resourceRows.select(scope, db, { where: eq(resources.id, id), limit: 1 });
  return row;
}

// A published resource of the scope by slug, for its public page (SPEC §8); no row for a
// draft, a suspended or an unknown one.
export const publishedResourceBySlug = (scope: TenantScope | HandleScope, db: Db, slug: string) =>
  resourceRows.statement(scope, db, getTableColumns(resources), {
    where: and(eq(resources.slug, slug), eq(resources.status, "published")),
    limit: 1,
  });

export async function getPublishedResourceBySlug(scope: TenantScope, db: Db, slug: string) {
  const [[row]] = await db.batch([publishedResourceBySlug(scope, db, slug)]);
  return row;
}

type ResourceUpdate = Parameters<typeof resourceRows.update>[2];

// Undefined when the resource is gone; a slug another resource of the tenant holds throws
// SlugTakenError (the UNIQUE index decides, so racing edits cannot both win). Also undefined, with
// nothing saved, for a new slug on a suspended resource: that would free the reported URL for a copy.
export async function updateResource(
  scope: TenantScope,
  db: Db,
  id: string,
  set: Omit<ResourceUpdate, "status" | "suspendedFrom">,
) {
  const [row] = await resourceRows
    .update(
      scope,
      db,
      set,
      and(
        eq(resources.id, id),
        set.slug === undefined
          ? undefined
          : or(ne(resources.status, "suspended"), eq(resources.slug, set.slug)),
      ),
    )
    .catch((error: unknown) => {
      throw isSlugConflict(error) ? new SlugTakenError() : error;
    });
  return row;
}

// Publish or unpublish. Only draft and published resources change: a suspended one stays
// suspended until an admin restores it. Undefined when nothing changed.
export async function setResourceStatus(
  scope: TenantScope,
  db: Db,
  id: string,
  status: "draft" | "published",
) {
  const [row] = await resourceRows.update(
    scope,
    db,
    { status },
    and(eq(resources.id, id), inArray(resources.status, SUSPENDABLE_RESOURCE_STATUSES)),
  );
  return row;
}

// A hard delete (resources have no deleted_at); returns the deleted row, or undefined. In the
// same batch (one transaction; foreign keys have no cascades, SPEC §5) its post links and
// files go too (their objects are only queued: run processDueDeletions next), and
// its leads and reports are kept, detached, with the title it has now. A suspended resource is not
// deleted, nor anything of it: its creator could otherwise create it again, published.
export async function deleteResource(scope: TenantScope, db: Db, id: string) {
  const tenantId = scopeTenantId(scope);
  if (tenantId === null) throw new TypeError("delete needs a tenant scope");
  const deletable = and(
    eq(resources.tenantId, tenantId),
    eq(resources.id, id),
    ne(resources.status, "suspended"),
  );
  const title = db.select({ title: resources.title }).from(resources).where(deletable);
  const detached = { resourceId: null, resourceTitle: sql`(${title})` };
  const [, , , , , rows] = await db.batch([
    ...deletionMoves(scope, db, UPLOAD_GRACE_MS, and(eq(files.resourceId, id), exists(title))),
    db
      .update(leads)
      .set(detached)
      .where(and(eq(leads.tenantId, tenantId), eq(leads.resourceId, id), exists(title))),
    db
      .update(reports)
      .set(detached)
      .where(and(eq(reports.tenantId, tenantId), eq(reports.resourceId, id), exists(title))),
    db
      .delete(resourcePosts)
      .where(
        and(eq(resourcePosts.tenantId, tenantId), eq(resourcePosts.resourceId, id), exists(title)),
      ),
    db.delete(resources).where(deletable).returning(),
  ]);
  return rows[0];
}

// The editor's autosave (SPEC §8). The write schema checks the block shape and size. A save
// applies only if `seq` is newer than the one that stored the current blocks, so an older save
// that arrives late cannot overwrite a newer one (D1 is last-write-wins). Undefined when the
// resource is gone or `seq` is stale. In the same transaction, and only if it applies, the
// resource's uploaded images (SPEC §6.3) that `mediaIds` (those the new blocks show) leaves out
// are stamped unused, those it shows are not any more, and those unused for MEDIA_UNUSED_MS are
// queued for deletion; `mediaQueued` counts them.
export async function setResourceBlocks(
  scope: TenantScope,
  db: Db,
  id: string,
  blocks: Blocks,
  seq: number,
  mediaIds: string[] = [],
) {
  const tenantId = scopeTenantId(scope);
  if (tenantId === null) throw new TypeError("save needs a tenant scope");
  const now = Date.now();
  const applies = and(
    eq(resources.tenantId, tenantId),
    eq(resources.id, id),
    lt(resources.blocksSeq, seq),
  );
  const media = and(
    eq(files.tenantId, tenantId),
    eq(files.resourceId, id),
    eq(files.kind, "media"),
    exists(
      db
        .select({ one: sql`1` })
        .from(resources)
        .where(applies),
    ),
  );
  const shown = sql`${files.id} in (select value from json_each(${JSON.stringify(mediaIds)}))`;
  const set = resourceUpdateSchema.parse({ blocks, blocksSeq: seq });
  // Cleared first, so an image shown again is never queued.
  const [, , queued, , rows] = await db.batch([
    db.update(files).set({ unusedSince: null }).where(and(media, shown)),
    ...deletionMoves(
      scope,
      db,
      UPLOAD_GRACE_MS,
      and(media, lt(files.unusedSince, new Date(now - MEDIA_UNUSED_MS))),
    ),
    db
      .update(files)
      .set({ unusedSince: new Date(now) })
      .where(and(media, sql`not ${shown}`, isNull(files.unusedSince))),
    db.update(resources).set(set).where(applies).returning(),
  ]);
  return rows[0] && { ...rows[0], mediaQueued: queued.meta.changes };
}
