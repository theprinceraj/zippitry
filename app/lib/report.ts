// The report form's words and limits (SPEC §7). Free of the schema, so visitors don't load it.
import type { ReportReason } from "~/server/db/schema";

export const REPORT_DETAILS_MAX = 1000;
// Ties a Turnstile token to the report form: set by the widget, checked by the server.
export const REPORT_ACTION = "report";

export const REPORT_REASON_LABELS: Record<ReportReason, string> = {
  spam: "Spam, scam or misleading",
  malware: "Malware or a harmful file",
  copyright: "Uses someone's work without permission",
  sexual: "Sexual content",
  harassment: "Harassment or hate",
  illegal: "Something illegal",
  other: "Something else",
};
