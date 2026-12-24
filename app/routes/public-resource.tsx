import { env } from "cloudflare:workers";
import { data, redirect } from "react-router";

import { GateModal } from "~/components/gates/gate-modal";
import { EMAIL_GATE_ACTION, gateSteps, isStepAvailable } from "~/components/gates/steps";
import { ResourceView, type ResourceViewData } from "~/components/resource-view";
import { mediaIdsOf, pageBlocks } from "~/lib/blocks";
import { siteContext } from "~/lib/site";
import {
  skipSourceRevalidation,
  useCarriedQuery,
  useReferrerSource,
} from "~/lib/use-referrer-source";
import { sendVisitorEvent } from "~/lib/visitor-event";
import { CREATOR_CACHE_CONTROL, creatorTenant, loaderCacheControl } from "~/server/creator";
import { leadEmailSchema } from "~/server/db/schema";
import { shownFiles } from "~/server/downloads";
import { carriedQuery, trackEvent, trackView } from "~/server/events";
import { logError } from "~/server/log";
import { captureMilestone, postHogEnabled } from "~/server/posthog";
import { saveLead } from "~/server/repo/leads";
import { getPublishedResourceBySlug, publishedResourceBySlug } from "~/server/repo/resources";
import { markFirstUnlock } from "~/server/repo/tenants";
import { turnstileKeys, verifyTurnstile } from "~/server/turnstile";
import { readUnlocks, unlockCookie } from "~/server/unlock";
import { signMedia } from "~/server/uploads";

import type { Route } from "./+types/public-resource";

const notFound = () => new Response("Not Found", { status: 404 });
const NO_STORE = { "Cache-Control": "private, no-store" };

// `<handle>.<root>/r/:slug` (SPEC §8): a published resource, anonymous like the profile (no
// session). Drafts, suspended and unknown slugs are 404; other hosts have no /r/. Gated blocks
// reach the HTML only when the visitor's zp_u cookie covers this resource (SPEC §7).
export async function loader({ context, request, params }: Route.LoaderArgs) {
  const site = context.get(siteContext);
  if (site.kind !== "creator") throw notFound();
  const { tenant, scope, db, rows } = await creatorTenant(site.handle, (by, d1) =>
    publishedResourceBySlug(by, d1, params.slug),
  );
  const resource = rows.at(0);
  if (!resource) throw notFound();
  const unlocked = (await readUnlocks(request, env, tenant.id)).has(resource.id);
  const blocks = pageBlocks(resource.blocks, unlocked);
  const { files, bundle } = await shownFiles(scope, db, resource.id, blocks, unlocked);
  const mediaIds = mediaIdsOf(blocks);
  const media = await signMedia(env, scope, db, resource.id, mediaIds);
  // Where the visitor came from goes on to the unlock, downloads and profile in their URLs.
  const query = carriedQuery(request);
  // Only public fields leave the server, and gated blocks only after unlock.
  const view: ResourceViewData = {
    creator: {
      handle: tenant.handle,
      displayName: tenant.displayName,
      avatarKey: tenant.avatarKey,
    },
    profileHref: `/${query}`,
    title: resource.title,
    summary: resource.summary,
    coverKey: resource.coverKey,
    blocks,
    media,
    files: files.map(({ id, name, size }) => ({ name, size, href: `/d/${id}${query}` })),
    bundle: bundle && { size: bundle.size, href: `/d/${bundle.id}${query}` },
    unlocked,
  };
  // The gate modal's steps, only while locked: each gate's label and the link it opens.
  const steps = unlocked ? [] : gateSteps(resource.gates);
  const keys = turnstileKeys(env);
  const needsTurnstile =
    steps.some((step) => step.type === "email") &&
    steps.every((step) => isStepAvailable(step, keys !== null));
  // Absolute URLs for link previews, from the request origin (the root domain is config).
  const origin = new URL(request.url).origin;
  const imageKey = resource.coverKey ?? tenant.avatarKey;
  trackView(request, tenant.id, resource);
  return data(
    {
      view,
      url: `${origin}/r/${resource.slug}`,
      image: imageKey ? `${origin}/_img/${imageKey}` : null,
      steps,
      query,
      // Public; Turnstile's script loads only when this is set (ADR-0004), so not on a resource
      // that another step keeps locked.
      siteKey: needsTurnstile ? (keys?.siteKey ?? null) : null,
    },
    // Unlocked HTML is this visitor's alone: no shared or browser cache may keep it. Nor may one
    // keep signed image URLs past their hour (SPEC §6.3).
    {
      headers: {
        "Cache-Control":
          unlocked || mediaIds.length > 0 ? "private, no-store" : CREATOR_CACHE_CONTROL,
      },
    },
  );
}

// The gate modal's post (SPEC §7): every link step done → the zp_u cookie gains this
// resource, then back to the page, which the cookie now unlocks. Honor gates cannot be checked,
// so the "done" values are all the proof there is; the rest guards against posts from elsewhere and
// unlocks the page could never offer. An email step also needs an address and a Turnstile token,
// and stores a lead; the address goes nowhere else (no log, cookie, URL or response).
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
  const steps = gateSteps(resource.gates);
  // A step the modal cannot offer (email without Turnstile keys, a broken stored link).
  const turnstile = turnstileKeys(env) !== null;
  if (steps.some((step) => !isStepAvailable(step, turnstile))) {
    return fail("This resource can't be unlocked yet.", 409);
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail("Finish every step, then press Unlock.", 400);
  }
  const done = new Set(form.getAll("done"));
  if (!steps.every((step, i) => step.type === "email" || done.has(String(i)))) {
    return fail("Finish every step, then press Unlock.", 400);
  }
  const hasEmail = steps.some((step) => step.type === "email");
  const email = leadEmailSchema.safeParse(form.get("email"));
  if (hasEmail && !email.success) return fail("Enter a valid email address.", 400);
  const existing = await readUnlocks(request, env, tenant.id);
  const cookie = await unlockCookie(env, tenant.id, existing, resource.id);
  if (!cookie) return fail("Unlocking is unavailable right now. Try again later.", 503);
  if (hasEmail && email.success) {
    const check = await verifyTurnstile(env, {
      token: form.get("cf-turnstile-response"),
      hostname: new URL(request.url).hostname,
      action: EMAIL_GATE_ACTION,
    });
    if (check === "failed") {
      return fail("The bot check failed. Complete it again, then press Unlock.", 400);
    }
    if (check === "unavailable") {
      return fail("The bot check could not run. Wait a moment, then press Unlock again.", 503);
    }
    try {
      if (await saveLead(scope, db, resource.id, email.data)) {
        trackEvent(request, tenant.id, { event: "email_captured", resourceId: resource.id });
      }
    } catch {
      logError("saving a lead failed", undefined, { resourceId: resource.id });
      return fail("Your email could not be saved. Press Unlock again.", 503);
    }
  }
  if (!existing.has(resource.id)) {
    trackEvent(request, tenant.id, { event: "unlock", resourceId: resource.id });
    // The creator's milestone, never the visitor's: nothing about them goes to PostHog.
    try {
      // Not while PostHog is off, so the once-only milestone is not used up unsent; the row read
      // above already says whether it was stamped, saving a write on most unlocks.
      if (tenant.firstUnlockAt === null && postHogEnabled() && (await markFirstUnlock(scope, db))) {
        captureMilestone(tenant.ownerUserId, "first_unlock_received", { resourceId: resource.id });
      }
    } catch (error) {
      logError("marking the first unlock failed", error);
    }
  }
  return redirect(`/r/${resource.slug}${carriedQuery(request)}`, {
    status: 303,
    headers: { ...NO_STORE, "Set-Cookie": cookie },
  });
}

// Keeps the root's Vary: Cookie and adds the loader's Cache-Control (200 only: errors skip it);
// an action's own Cache-Control (private, no-store) wins over the loader's.
export const headers = loaderCacheControl;

export const shouldRevalidate = skipSourceRevalidation;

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
  const { steps, siteKey } = loaderData;
  const { slug } = params;
  useReferrerSource();
  // The loader's hrefs end with its query; the page may have added `s` since (#130).
  const query = useCarriedQuery(loaderData.query);
  const carry = (href: string) => href.slice(0, href.length - loaderData.query.length) + query;
  const { view: loaded } = loaderData;
  const view =
    query === loaderData.query
      ? loaded
      : {
          ...loaded,
          profileHref: carry(loaded.profileHref),
          files: loaded.files.map((file) => ({ ...file, href: file.href && carry(file.href) })),
          bundle: loaded.bundle && {
            ...loaded.bundle,
            href: loaded.bundle.href && carry(loaded.bundle.href),
          },
        };
  const gate = steps.length > 0 && (
    <GateModal
      steps={steps}
      siteKey={siteKey}
      creatorName={view.creator.displayName}
      result={actionData}
      onOpenStep={(step) => sendVisitorEvent({ event: "gate_step_click", slug, step }, query)}
    />
  );
  // Keyed by slug: another resource starts with fresh steps and no reveal. The gate is inside it.
  return (
    <ResourceView
      key={slug}
      view={view}
      gate={gate}
      reportHref={`/report?resource=${slug}${query.replace("?", "&")}`}
      onPromptCopy={() => sendVisitorEvent({ event: "prompt_copy", slug }, query)}
    />
  );
}
