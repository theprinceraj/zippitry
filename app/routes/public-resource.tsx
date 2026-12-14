import { env } from "cloudflare:workers";
import { data } from "react-router";

import { ResourceView, type ResourceViewData } from "~/components/resource-view";
import { normalizeLegacyBlocks, visibleBlocks } from "~/lib/blocks";
import { siteContext } from "~/lib/site";
import { CREATOR_CACHE_CONTROL, creatorTenant, loaderCacheControl } from "~/server/creator";
import { getPublishedResourceBySlug } from "~/server/repo/resources";
import { readUnlocks } from "~/server/unlock";

import type { Route } from "./+types/public-resource";

const notFound = () => new Response("Not Found", { status: 404 });

// `<handle>.<root>/r/:slug` (SPEC §8): a published resource, anonymous like the profile (no
// session). Drafts, suspended and unknown slugs are 404; other hosts have no /r/. Gated blocks
// reach the HTML only when the visitor's zp_u cookie covers this resource (SPEC §7).
export async function loader({ context, request, params }: Route.LoaderArgs) {
  const site = context.get(siteContext);
  if (site.kind !== "creator") throw notFound();
  const { tenant, scope, db } = await creatorTenant(site.handle);
  const resource = await getPublishedResourceBySlug(scope, db, params.slug);
  if (!resource) throw notFound();
  const unlocked = (await readUnlocks(request, env, tenant.id)).has(resource.id);
  // Only public fields leave the server, and gated blocks only after unlock.
  const view: ResourceViewData = {
    creator: {
      handle: tenant.handle,
      displayName: tenant.displayName,
      avatarKey: tenant.avatarKey,
    },
    profileHref: "/",
    title: resource.title,
    summary: resource.summary,
    coverKey: resource.coverKey,
    blocks: normalizeLegacyBlocks(visibleBlocks(resource.blocks, unlocked)),
    unlocked,
  };
  // Absolute URLs for link previews, from the request origin (the root domain is config).
  const origin = new URL(request.url).origin;
  const imageKey = resource.coverKey ?? tenant.avatarKey;
  return data(
    {
      view,
      url: `${origin}/r/${resource.slug}`,
      image: imageKey ? `${origin}/_img/${imageKey}` : null,
    },
    // Unlocked HTML is this visitor's alone: no shared or browser cache may keep it.
    { headers: { "Cache-Control": unlocked ? "private, no-store" : CREATOR_CACHE_CONTROL } },
  );
}

// Keeps the root's Vary: Cookie and adds the loader's Cache-Control (200 only: errors skip it).
export const headers = loaderCacheControl;

export function meta({ loaderData }: Route.MetaArgs) {
  if (!loaderData) return [{ title: "Zippitry" }];
  const { view, url, image } = loaderData;
  const name = view.creator.displayName;
  const title = `${view.title} · ${name}`;
  const description = view.summary ?? `A resource from ${name} on Zippitry.`;
  return [
    { title },
    { name: "description", content: description },
    { property: "og:type", content: "article" },
    { property: "og:title", content: title },
    { property: "og:description", content: description },
    { property: "og:url", content: url },
    ...(image ? [{ property: "og:image", content: image }] : []),
    // The large card only has a picture worth it when there is a cover.
    { name: "twitter:card", content: view.coverKey ? "summary_large_image" : "summary" },
  ];
}

export default function PublicResource({ loaderData }: Route.ComponentProps) {
  return <ResourceView view={loaderData.view} />;
}
