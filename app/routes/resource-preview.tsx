import { env } from "cloudflare:workers";
import { data, Link } from "react-router";

import { ResourceView, type ResourceViewData } from "~/components/resource-view";
import { mediaIdsOf, pageBlocks } from "~/lib/blocks";
import { creatorSiteUrl, siteContext } from "~/lib/site";
import { loaderCacheControl } from "~/server/creator";
import { getDb } from "~/server/db/client";
import { shownFiles } from "~/server/downloads";
import { getResource } from "~/server/repo/resources";
import { requireWorkspace } from "~/server/session";
import { signMedia } from "~/server/uploads";

import type { Route } from "./+types/resource-preview";

const notFound = () => new Response("Not Found", { status: 404 });

// app.<root> only: the creator's own resource as its public page would show it, in any status.
// Another tenant's id is a 404. Gated blocks stay cut, as for a visitor who has not unlocked.
export async function loader({ context, request, params }: Route.LoaderArgs) {
  if (context.get(siteContext).kind !== "dashboard") throw notFound();
  const { tenant, scope } = requireWorkspace(context, request);
  const db = getDb(env.DB);
  const resource = await getResource(scope, db, params.id);
  if (!resource) throw notFound();
  const blocks = pageBlocks(resource.blocks, false);
  const { files, bundle } = await shownFiles(scope, db, resource.id, blocks, false);
  const view: ResourceViewData = {
    creator: {
      handle: tenant.handle,
      displayName: tenant.displayName,
      avatarKey: tenant.avatarKey,
    },
    profileHref: creatorSiteUrl(request.url, env.ROOT_DOMAIN, tenant.handle),
    title: resource.title,
    summary: resource.summary,
    coverKey: resource.coverKey,
    blocks,
    media: await signMedia(env, scope, db, resource.id, mediaIdsOf(blocks)),
    // No links: /d/:fileId answers only on the creator host, for published resources.
    files: files.map(({ name, size }) => ({ name, size })),
    bundle: bundle && { size: bundle.size },
    unlocked: false,
  };
  // Drafts are private: never stored by a browser or a shared cache.
  return data({ view, id: resource.id }, { headers: { "Cache-Control": "private, no-store" } });
}

export const headers = loaderCacheControl;

export function meta({ loaderData }: Route.MetaArgs) {
  return [
    { title: `Preview: ${loaderData?.view.title ?? "Resource"} · Zippitry` },
    { name: "robots", content: "noindex" },
  ];
}

export default function ResourcePreview({ loaderData }: Route.ComponentProps) {
  return (
    <>
      <p className="border-b border-border bg-subtle px-4 py-2 text-sm sm:px-8">
        <Link
          to={`/resources/${loaderData.id}`}
          className="inline-block rounded-md py-1 font-medium text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          Back to editor
        </Link>
      </p>
      <ResourceView view={loaderData.view} preview />
    </>
  );
}
