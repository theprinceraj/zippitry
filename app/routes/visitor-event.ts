import { z } from "zod";

import { stepGates } from "~/components/gates/steps";
import { siteContext } from "~/lib/site";
import { SLUG_MAX } from "~/lib/slug";
import type { VisitorEvent } from "~/lib/visitor-event";
import { creatorTenant } from "~/server/creator";
import { trackEvent } from "~/server/events";
import { getPublishedResourceBySlug } from "~/server/repo/resources";

import type { Route } from "./+types/visitor-event";

const refuse = (status: number) => new Response(null, { status });
// Far above what sendVisitorEvent sends.
const BODY_MAX_BYTES = 512;

const slug = z.string().min(1).max(SLUG_MAX);
const bodySchema: z.ZodType<VisitorEvent> = z.discriminatedUnion("event", [
  z.strictObject({ event: z.literal("prompt_copy"), slug }),
  z.strictObject({ event: z.literal("gate_step_click"), slug, step: z.number().int().min(0) }),
]);

// GET has nothing to show.
export function loader() {
  throw refuse(404);
}

// `<handle>.<root>/api/e` (SPEC §8a): the events only the browser sees. Every well-formed one gets
// the same 204, written or not, so the answer says nothing about drafts, gates or gated prompts.
export async function action({ context, request }: Route.ActionArgs) {
  const site = context.get(siteContext);
  if (site.kind !== "creator") throw refuse(404);
  if (request.method !== "POST") throw refuse(405);
  // The Worker refuses a foreign Origin (SPEC §10); this post also needs one, its own.
  if (request.headers.get("Origin") !== new URL(request.url).origin) throw refuse(403);
  // Refused unread; a body without a length could be any size.
  const length = Number(request.headers.get("Content-Length") ?? Number.NaN);
  if (!(length <= BODY_MAX_BYTES)) throw refuse(413);
  const json: unknown = await request.json().catch(() => null);
  const body = bodySchema.safeParse(json);
  if (!body.success) throw refuse(400);

  const { tenant, scope, db } = await creatorTenant(site.handle);
  const resource = await getPublishedResourceBySlug(scope, db, body.data.slug);
  if (resource && body.data.event === "prompt_copy") {
    trackEvent(request, tenant.id, { event: "prompt_copy", resourceId: resource.id });
  }
  if (resource && body.data.event === "gate_step_click") {
    // The platform is the stored gate's, not the browser's word.
    const gate = stepGates(resource.gates).at(body.data.step);
    if (gate && gate.type !== "email") {
      const { platform } = gate;
      trackEvent(request, tenant.id, {
        event: "gate_step_click",
        resourceId: resource.id,
        platform,
      });
    }
  }
  return refuse(204);
}
