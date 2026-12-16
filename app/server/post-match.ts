// The "Paste the post link" box's POST to `<handle>.<root>/` (SPEC §7).
import { env } from "cloudflare:workers";
import { data, redirect } from "react-router";

import { parsePostUrl, POST_MATCH_ACTION } from "~/lib/post-url";

import { creatorTenant } from "./creator";
import { carriedQuery, trackEvent } from "./events";
import { clientNetwork, isRateLimited } from "./rate-limit";
import { findPublishedResourceByPost } from "./repo/resource-posts";
import { getSuggestedResource } from "./repo/resources";
import { verifyTurnstile } from "./turnstile";

const NO_STORE = { "Cache-Control": "private, no-store" };

type MatchFailure = { error: string; suggestion: { title: string; href: string } | null };

const fail = (error: string, status: number, suggestion: MatchFailure["suggestion"] = null) =>
  data<MatchFailure>({ error, suggestion }, { status, headers: NO_STORE });

// 303 to the published resource the pasted post belongs to, or a message. A post linked to a
// draft or suspended resource answers exactly like an unknown one, so it does not leak.
export async function matchPost(request: Request, handle: string) {
  // The Worker refuses a foreign Origin (SPEC §10); this post also needs one, its own.
  const { origin, hostname } = new URL(request.url);
  if (request.headers.get("Origin") !== origin) {
    throw new Response("Forbidden", { status: 403 });
  }
  const { tenant, scope, db } = await creatorTenant(handle);

  if (await isRateLimited(env.FORM_LIMITER, `match:${tenant.id}:${clientNetwork(request)}`)) {
    return fail("Too many tries. Wait a minute, then try again.", 429);
  }
  const form = await request.formData().catch(() => null);
  const url = form?.get("url");
  const post = typeof url === "string" ? parsePostUrl(url) : null;
  if (!post) {
    return fail(
      "That is not a post link we can read. Paste the full https:// link of an X, Instagram, TikTok or YouTube post. Short links (like vm.tiktok.com) don't work: open the post in a browser and copy its address.",
      400,
    );
  }
  const check = await verifyTurnstile(env, {
    token: form?.get("cf-turnstile-response"),
    hostname,
    action: POST_MATCH_ACTION,
  });
  if (check === "failed") {
    return fail("The bot check failed. Wait for it to finish again, then retry.", 400);
  }
  if (check === "unavailable") {
    return fail("The bot check could not run. Wait a moment, then try again.", 503);
  }
  const match = await findPublishedResourceByPost(scope, db, post);
  if (match) {
    trackEvent(request, tenant.id, { event: "match_success", resourceId: match.id, post });
    const href = `/r/${match.slug}${carriedQuery(request, post)}`;
    return redirect(href, { status: 303, headers: NO_STORE });
  }
  trackEvent(request, tenant.id, { event: "match_fail", post });
  const suggested = await getSuggestedResource(scope, db);
  return fail(
    "We couldn't find a resource for that post.",
    404,
    suggested
      ? { title: suggested.title, href: `/r/${suggested.slug}${carriedQuery(request)}` }
      : null,
  );
}
