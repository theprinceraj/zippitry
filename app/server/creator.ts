import { env } from "cloudflare:workers";
import type { HeadersFunction } from "react-router";

import { getDb } from "./db/client";
import { tenantScope } from "./repo/scope";
import { findTenantByHandle, type PageQuery } from "./repo/tenants";

const notFound = () => new Response("Not Found", { status: 404 });
const unavailable = () => new Response("Unavailable", { status: 451 });

// Creator pages are the same for every visitor (no session), so browsers may keep them for a
// minute; Vary: Cookie from the root still separates the theme and zp_u cookies' variants. The
// one exception, a resource page its zp_u cookie unlocks, is sent `private, no-store` instead.
// 60 s matches the handle cache, so edits show within the lag SPEC §4 already allows.
export const CREATOR_CACHE_CONTROL = "public, max-age=60";

// `<handle>.<root>` pages (SPEC §4, §8): anonymous, so no session lookup. `rows` are those of
// `page`, read together with the tenant, whose current status wins over the cache.
// Throws 404 for an unknown or deleted workspace and 451 for a suspended one.
export async function creatorTenant<Row = never>(handle: string, page?: PageQuery<Row>) {
  const db = getDb(env.DB);
  const site = await findTenantByHandle({ db, kv: env.KV }, handle, page);
  if (!site || site.status === "deleted") throw notFound();
  if (site.status === "suspended" || !site.tenant) throw unavailable();
  return { tenant: site.tenant, rows: site.rows, scope: tenantScope(site.id), db };
}

// A route `headers` that keeps the parent's (the root's Vary: Cookie) and adds the action's
// Cache-Control, else the loader's. A thrown 404/451 has no loader headers, so it is never cached.
export const loaderCacheControl: HeadersFunction = ({
  parentHeaders,
  loaderHeaders,
  actionHeaders,
}) => {
  const merged = new Headers(parentHeaders);
  const cacheControl = actionHeaders.get("Cache-Control") ?? loaderHeaders.get("Cache-Control");
  if (cacheControl) merged.set("Cache-Control", cacheControl);
  return merged;
};
