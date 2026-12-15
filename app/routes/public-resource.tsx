import { env } from "cloudflare:workers";
import { data, type HeadersFunction, redirect } from "react-router";

import { GateModal } from "~/components/gates/gate-modal";
import { gateStep } from "~/components/gates/steps";
import { ResourceView, type ResourceViewData } from "~/components/resource-view";
import { pageBlocks } from "~/lib/blocks";
import { siteContext } from "~/lib/site";
import { CREATOR_CACHE_CONTROL, creatorTenant, loaderCacheControl } from "~/server/creator";
import { shownFiles } from "~/server/downloads";
import { getPublishedResourceBySlug } from "~/server/repo/resources";
import { readUnlocks, unlockCookie } from "~/server/unlock";

import type { Route } from "./+types/public-resource";

const notFound = () => new Response("Not Found", { status: 404 });
const NO_STORE = { "Cache-Control": "private, no-store" };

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
  const blocks = pageBlocks(resource.blocks, unlocked);
  const files = await shownFiles(scope, db, resource.id, blocks, unlocked);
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
    blocks,
    files: files.map(({ id, name, size }) => ({ name, size, href: `/d/${id}` })),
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
      // The gate modal's steps, only while locked: each gate's label and the link it opens.
      steps: unlocked ? [] : resource.gates.map(gateStep),
    },
    // Unlocked HTML is this visitor's alone: no shared or browser cache may keep it.
    { headers: { "Cache-Control": unlocked ? "private, no-store" : CREATOR_CACHE_CONTROL } },
  );
}

// The gate modal's post (SPEC §7): every step's Done ticked → the zp_u cookie gains this
// resource, then back to the page, which the cookie now unlocks. Honor gates cannot be checked,
// so the ticks are all the proof there is; the rest guards against posts from elsewhere and
// unlocks the page could never offer.
export async function action({ context, request, params }: Route.ActionArgs) {
  const site = context.get(siteContext);
  if (site.kind !== "creator") throw notFound();
  // The Worker refuses a foreign Origin (SPEC §10); this post also needs one, its own.
  if (request.headers.get("Origin") !== new URL(request.url).origin) {
    throw new Response("Forbidden", { status: 403 });
  }
  const { tenant, scope, db } = await creatorTenant(site.handle);
  const resource = await getPublishedResourceBySlug(scope, db, params.slug);
  if (!resource || resource.gates.length === 0) throw notFound();
  const fail = (error: string, status: number) => data({ error }, { status, headers: NO_STORE });
  // A step the modal cannot offer (email until #26, a broken stored link) keeps it locked.
  if (resource.gates.some((gate) => !gateStep(gate).href)) {
    return fail("This resource can't be unlocked yet.", 409);
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail("Finish every step, then press Unlock.", 400);
  }
  const done = new Set(form.getAll("done"));
  if (!resource.gates.every((_, i) => done.has(String(i)))) {
    return fail("Finish every step, then press Unlock.", 400);
  }
  const existing = await readUnlocks(request, env, tenant.id);
  const cookie = await unlockCookie(env, tenant.id, existing, resource.id);
  if (!cookie) return fail("Unlocking is unavailable right now. Try again later.", 503);
  return redirect(`/r/${resource.slug}`, {
    status: 303,
    headers: { ...NO_STORE, "Set-Cookie": cookie },
  });
}

// Keeps the root's Vary: Cookie and adds the loader's Cache-Control (200 only: errors skip it);
// an action's own Cache-Control (private, no-store) wins over the loader's.
export const headers: HeadersFunction = (args) => {
  const merged = new Headers(loaderCacheControl(args));
  const cacheControl = args.actionHeaders.get("Cache-Control");
  if (cacheControl) merged.set("Cache-Control", cacheControl);
  return merged;
};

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

export default function PublicResource({ loaderData, actionData, params }: Route.ComponentProps) {
  const { view, steps } = loaderData;
  const gate = steps.length > 0 && <GateModal steps={steps} error={actionData?.error} />;
  // Keyed by slug: another resource starts with fresh steps and no reveal. The gate is inside it.
  return <ResourceView key={params.slug} view={view} gate={gate} />;
}
