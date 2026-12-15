import { and, asc, eq } from "drizzle-orm";

import type { ParsedPost } from "../../lib/post-url";
import type { Db } from "../db/client";
import { resourcePostInsertSchema, resourcePosts, resourcePostUpdateSchema } from "../db/schema";
import type { TenantScope } from "./scope";
import { scopedTable } from "./scoped";

const postRows = scopedTable(resourcePosts, {
  scopeKey: "tenantId",
  insertSchema: resourcePostInsertSchema,
  updateSchema: resourcePostUpdateSchema,
});

export class PostTakenError extends Error {
  constructor() {
    super("Post is already linked");
  }
}

const isDuplicate = (error: unknown) => {
  for (let e = error; e instanceof Error; e = e.cause) {
    if (/UNIQUE constraint failed: resource_posts\./.test(e.message)) return true;
  }
  return false;
};

// A resource's post links, oldest first.
export const listResourcePosts = (scope: TenantScope, db: Db, resourceId: string) =>
  postRows.selectFields(
    scope,
    db,
    { id: resourcePosts.id, platform: resourcePosts.platform, url: resourcePosts.url },
    { where: eq(resourcePosts.resourceId, resourceId), orderBy: [asc(resourcePosts.createdAt)] },
  );

// Links a parsed post to the resource. A post already linked anywhere in the workspace (this
// resource or another) throws PostTakenError: the UNIQUE index decides, so racing adds cannot
// both win. The caller has checked that the resource belongs to the scope.
export async function addResourcePost(
  scope: TenantScope,
  db: Db,
  resourceId: string,
  post: ParsedPost,
) {
  try {
    const [row] = await postRows.insert(scope, db, { resourceId, ...post });
    return row;
  } catch (error) {
    throw isDuplicate(error) ? new PostTakenError() : error;
  }
}

// Unlinks one post of the resource; undefined when it is already gone.
export async function removeResourcePost(
  scope: TenantScope,
  db: Db,
  resourceId: string,
  postRowId: string,
) {
  const [row] = await postRows.delete(
    scope,
    db,
    and(eq(resourcePosts.id, postRowId), eq(resourcePosts.resourceId, resourceId)),
  );
  return row;
}

// Run before the resource itself is deleted: foreign keys have no cascades (SPEC §5).
export const removeResourcePosts = (scope: TenantScope, db: Db, resourceId: string) =>
  postRows.delete(scope, db, eq(resourcePosts.resourceId, resourceId));
