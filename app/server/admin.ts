// The forms of /admin and /admin/suspended (SPEC §8), and the one number that is not in D1.
import { env } from "cloudflare:workers";
import { data, type RouterContextProvider } from "react-router";
import { z } from "zod";

import { AUDIT_NOTE_MAX } from "../lib/admin";
import { getDb } from "./db/client";
import { queryEvents, sqlString, sqlTime } from "./events-query";
import { closeReport, setResourceSuspended, setTenantSuspended } from "./repo/admin";
import { PLATFORM_SCOPE } from "./repo/scope";
import { requireAdmin } from "./session";

const id = z.string().min(1).max(64);
const formSchema = z.intersection(
  z.discriminatedUnion("intent", [
    z.object({ intent: z.enum(["suspend-tenant", "restore-tenant"]), tenant: id }),
    z.object({ intent: z.enum(["suspend-resource", "restore-resource"]), resource: id }),
    z.object({ intent: z.enum(["dismiss", "mark-actioned"]), report: id }),
  ]),
  z.object({
    // The report the form was shown with, if any.
    report: id.optional(),
    // Forms send line breaks as CRLF; the browser's maxLength counts each as one character.
    note: z
      .string()
      .default("")
      .transform((note) => note.replaceAll("\r\n", "\n").trim() || null)
      .pipe(z.string().max(AUDIT_NOTE_MAX, `Use at most ${AUDIT_NOTE_MAX} characters.`).nullable()),
  }),
);
type AdminForm = z.infer<typeof formSchema>;

const DONE: Record<AdminForm["intent"], string> = {
  "suspend-tenant": "Workspace suspended.",
  "restore-tenant": "Workspace restored.",
  "suspend-resource": "Resource suspended.",
  "restore-resource": "Resource restored.",
  dismiss: "Report dismissed.",
  "mark-actioned": "Report marked as actioned.",
};

function run(adminUserId: string, form: AdminForm): Promise<boolean> {
  const db = getDb(env.DB);
  const by = { adminUserId, note: form.note };
  const reportId = form.report;
  switch (form.intent) {
    case "suspend-tenant":
    case "restore-tenant": {
      const suspend = form.intent === "suspend-tenant";
      const ctx = { db, kv: env.KV };
      return setTenantSuspended(PLATFORM_SCOPE, ctx, {
        ...by,
        tenantId: form.tenant,
        suspend,
        reportId,
      });
    }
    case "suspend-resource":
    case "restore-resource": {
      const suspend = form.intent === "suspend-resource";
      return setResourceSuspended(PLATFORM_SCOPE, db, {
        ...by,
        resourceId: form.resource,
        suspend,
        reportId,
      });
    }
    // dismiss and mark-actioned
    default: {
      const status = form.intent === "dismiss" ? "dismissed" : "actioned";
      return closeReport(PLATFORM_SCOPE, db, { ...by, reportId: form.report, status });
    }
  }
}

export async function adminAction(context: Readonly<RouterContextProvider>, request: Request) {
  const admin = requireAdmin(context);
  const parsed = formSchema.safeParse(Object.fromEntries(await request.formData()));
  if (!parsed.success) {
    const note = parsed.error.issues.find((issue) => issue.path[0] === "note");
    const message = note ? `Note: ${note.message}` : "Unknown action.";
    return data({ ok: false, message }, { status: 400 });
  }
  if (await run(admin.id, parsed.data))
    return data({ ok: true, message: DONE[parsed.data.intent] });
  return data(
    { ok: false, message: "Nothing changed: this was already done, or it no longer exists." },
    { status: 409 },
  );
}

// Unlocks since midnight UTC on every page; null when Analytics Engine cannot say.
export async function unlocksToday(now = new Date()): Promise<number | null> {
  const midnight = new Date(now);
  midnight.setUTCHours(0, 0, 0, 0);
  const rows = await queryEvents(
    env,
    z.object({ unlocks: z.coerce.number() }),
    (dataset) =>
      `SELECT SUM(_sample_interval) AS unlocks FROM ${dataset} WHERE blob1 = ${sqlString("unlock")} AND timestamp >= ${sqlTime(midnight)}`,
  );
  return rows && (rows[0]?.unlocks ?? 0);
}
