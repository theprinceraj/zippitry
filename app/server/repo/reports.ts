import type { Db } from "../db/client";
import { reportInsertSchema, type ReportReason, reports, reportUpdateSchema } from "../db/schema";
import type { TenantScope } from "./scope";
import { scopedTable } from "./scoped";

const reportRows = scopedTable(reports, {
  scopeKey: "tenantId",
  insertSchema: reportInsertSchema,
  updateSchema: reportUpdateSchema,
});

// Stores a visitor's report of the workspace's page, or of one resource. The caller has checked
// that the resource belongs to the scope. Throws if the resource was deleted meanwhile (the
// foreign key refuses the row).
export async function saveReport(
  scope: TenantScope,
  db: Db,
  values: { resourceId: string | null; reason: ReportReason; details: string | null },
) {
  try {
    await reportRows.insert(scope, db, values);
  } catch {
    // Drizzle's error quotes the query's values, so it must not reach a log.
    throw new Error("Saving a report failed");
  }
}
