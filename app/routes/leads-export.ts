import { env } from "cloudflare:workers";

import { csvRow } from "~/lib/csv";
import { siteContext } from "~/lib/site";
import { getDb } from "~/server/db/client";
import { keepRequestId, logError } from "~/server/log";
import { listLeads } from "~/server/repo/leads";
import { requireWorkspace } from "~/server/session";

import type { Route } from "./+types/leads-export";

// Leads read per query. Large, because a Worker request may only run so many D1 queries.
const BATCH = 1000;

// GET /leads/export, app.<root> only: every lead of the workspace as CSV, read and sent in batches
// so the whole list is never in memory. A failed read breaks the download off instead of ending it
// as if it were complete.
export function loader({ context, request }: Route.LoaderArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  const { scope } = requireWorkspace(context, request);
  const db = getDb(env.DB);
  const encoder = new TextEncoder();
  let before: string | undefined;
  const logFailure = keepRequestId((error: unknown) => logError("leads export broke off", error));

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // The BOM makes Excel read the file as UTF-8.
      controller.enqueue(encoder.encode(`﻿${csvRow(["Email", "Resource", "Collected at (UTC)"])}`));
    },
    async pull(controller) {
      const rows = await listLeads(scope, db, { before, limit: BATCH }).catch((error: unknown) => {
        // The 200 is already sent, so nothing else reports this.
        logFailure(error);
        // Not the error itself: Cloudflare records what a stream throws unredacted.
        throw new Error("leads export broke off");
      });
      if (rows.length > 0) {
        const lines = rows.map((r) => csvRow([r.email, r.title, r.createdAt.toISOString()]));
        controller.enqueue(encoder.encode(lines.join("")));
        before = rows[rows.length - 1].id;
      }
      if (rows.length < BATCH) controller.close();
    },
  });
  const day = new Date().toISOString().slice(0, 10);
  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="leads-${day}.csv"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
