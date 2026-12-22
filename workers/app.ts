import { createRequestHandler, RouterContextProvider } from "react-router";

import { routeHost, siteContext } from "~/lib/site";
import { newNonce, NO_FRAMING, nonceContext, pagePolicy } from "~/server/csp";
import { getDb } from "~/server/db/client";
import { serveImage } from "~/server/images";
import { logError, newRequestId, withRequestId } from "~/server/log";
import { CRON_MIGRATIONS_HOUR, queueMigrations, runJob } from "~/server/migrate";
import { limitPublicRequest } from "~/server/public-limits";
import { deleteStaleSessions } from "~/server/repo/sessions";
import {
  isCrossOriginMutation,
  loadSession,
  SESSION_COOKIE,
  storageBrokenContext,
  tenantContext,
  userContext,
} from "~/server/session";
import { CRON_ROLLUP_HOUR, rollUpStats } from "~/server/stats-rollup";
import { checkStorageConns, STORAGE_CHECK_CRON } from "~/server/storage-health";
import { sweepUploads } from "~/server/uploads";

const requestHandler = createRequestHandler(
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE,
);

async function handle(request: Request, env: Env, nonce: string): Promise<Response> {
  const url = new URL(request.url);
  // HSTS covers a browser only after its first secure visit. Local dev has no HTTPS.
  if (url.protocol === "http:" && env.ROOT_DOMAIN !== "localhost") {
    url.protocol = "https:";
    return Response.redirect(url.toString(), 308);
  }
  // CSRF (SPEC §10), for every host and route.
  if (isCrossOriginMutation(request)) {
    return new Response("Forbidden", { status: 403 });
  }

  const route = routeHost(url.hostname, env.ROOT_DOMAIN);

  if (route.kind === "redirect") {
    url.hostname = route.to;
    return Response.redirect(url.toString(), 301);
  }
  if (route.kind === "not-found") {
    return new Response("Not Found", { status: 404 });
  }
  // Before any lookup, so a flood (of made-up subdomains too) costs no D1 or KV (SPEC §4, §7).
  const limited = await limitPublicRequest(request, env, route.site);
  if (limited) return limited;

  // Avatars and covers on every host (creator pages, OG crawlers), without a session lookup.
  // A creator host serves only its own workspace's.
  if (url.pathname.startsWith("/_img/")) return serveImage(request, env, route.site);

  const context = new RouterContextProvider();
  context.set(siteContext, route.site);
  context.set(nonceContext, nonce);
  if (route.site.kind !== "dashboard") return requestHandler(request, context);

  // Sessions live only on app.<root>: resolve the user and workspace once, before any loader runs.
  // If D1 fails, the visitor is treated as signed out (keeping the cookie) instead of every
  // dashboard URL answering 500.
  let session: Awaited<ReturnType<typeof loadSession>>;
  try {
    session = await loadSession(getDb(env.DB), request);
  } catch (error) {
    logError("session lookup failed", error);
    session = {
      user: null,
      tenant: null,
      storageBroken: false,
      setCookie: null,
    };
  }
  context.set(userContext, session.user);
  context.set(tenantContext, session.tenant);
  context.set(storageBrokenContext, session.storageBroken);
  const response = await requestHandler(request, context);
  // A route that set the session cookie itself (sign-in, sign-out) wins over the refresh.
  const routeSetsSession = response.headers
    .getSetCookie()
    .some((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (!session.setCookie || routeSetsSession) return response;
  const refreshed = new Response(response.body, response);
  refreshed.headers.append("Set-Cookie", session.setCookie);
  return refreshed;
}

export default {
  // Every answer names its request in `x-request-id`, the `requestId` of anything logged meanwhile
  // (docs/runbooks/errors.md). A cached page repeats the id of the request that rendered it, which
  // is harmless: the id says nothing about the visitor, and error answers are not cached publicly.
  fetch(request, env) {
    const requestId = newRequestId(request);
    return withRequestId(requestId, async () => {
      const nonce = newNonce();
      let response: Response;
      try {
        response = await handle(request, env, nonce);
      } catch (error) {
        logError("request failed", error);
        response = new Response("Internal Server Error", {
          status: 500,
          headers: { "Cache-Control": "no-store" },
        });
      }
      // A copy, because some responses (Response.redirect) have immutable headers.
      const identified = new Response(response.body, response);
      identified.headers.set("x-request-id", requestId);
      // Every answer, every host (#46): no MIME sniffing, and no page may be framed by another
      // site; pages also say which scripts may run (#142). Appended, so a route's own policy
      // (images.ts) is enforced alongside this one.
      identified.headers.set("X-Content-Type-Options", "nosniff");
      const isPage = response.headers.get("Content-Type")?.startsWith("text/html") ?? false;
      identified.headers.append(
        "Content-Security-Policy",
        isPage ? pagePolicy(new URL(request.url).hostname, env.ROOT_DOMAIN, nonce) : NO_FRAMING,
      );
      // Production only (wrangler.jsonc): a browser remembers it for a year, whatever we do later.
      // Everywhere but production. Not robots.txt: a crawler kept out never sees a noindex.
      if (!env.SEARCH_INDEXING) identified.headers.set("X-Robots-Tag", "noindex");
      if (env.HSTS) identified.headers.set("Strict-Transport-Security", env.HSTS);
      return identified;
    });
  },

  // Cron triggers in wrangler.jsonc (staging, production). The storage check (SPEC §6.4) has its
  // own, daily, so it has an invocation's limits to itself. The other, hourly, deletes expired
  // sessions and sessions of soft-deleted users (SPEC §10), and uploads never confirmed or removed
  // earlier (SPEC §6.2), once a day queues trial files still to move (SPEC §6.4), and once a day
  // rolls up the stats (SPEC §8a). Its jobs share one invocation's 50 D1 queries and 50
  // subrequests (budget in app/server/uploads.ts).
  scheduled(controller, env) {
    return withRequestId(newRequestId(), async () => {
      const db = getDb(env.DB);
      const at = controller.scheduledTime;
      // Each job runs even if another fails; the first failure is thrown so the run shows as
      // failed.
      const jobs: [string, Promise<unknown>][] =
        controller.cron === STORAGE_CHECK_CRON
          ? [["storage check failed", checkStorageConns(env, db, at)]]
          : [
              ["session sweep failed", deleteStaleSessions(db, at)],
              ["upload sweep failed", sweepUploads(env, db, at)],
            ];
      const hour = new Date(at).getUTCHours();
      if (controller.cron !== STORAGE_CHECK_CRON && hour === CRON_MIGRATIONS_HOUR) {
        jobs.push(["migration sweep failed", queueMigrations(env, db)]);
      }
      if (controller.cron !== STORAGE_CHECK_CRON && hour === CRON_ROLLUP_HOUR) {
        jobs.push(["stats rollup failed", rollUpStats(db, at)]);
      }
      const results = await Promise.allSettled(jobs.map(([, job]) => job));
      const labels = jobs.map(([label]) => label);
      results.forEach((result, i) => {
        if (result.status === "rejected") logError(labels[i], result.reason);
      });
      const failed = results.findIndex((result) => result.status === "rejected");
      // Not the error itself: Cloudflare records what is thrown here unredacted.
      if (failed >= 0) throw new Error(labels[failed]);
    });
  },

  // The JOBS queue (app/server/migrate.ts), one message at a time (wrangler.jsonc). A failed one is
  // tried again later by the queue.
  async queue(batch, env) {
    for (const message of batch.messages) {
      await withRequestId(newRequestId(), async () => {
        try {
          await runJob(env, getDb(env.DB), message.body);
          message.ack();
        } catch (error) {
          logError("job failed, tried again later", error, { attempts: message.attempts });
          message.retry();
        }
      });
    }
  },
} satisfies ExportedHandler<Env>;
