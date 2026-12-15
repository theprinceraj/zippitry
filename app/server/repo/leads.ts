import type { Db } from "../db/client";
import { leadInsertSchema, leads, leadUpdateSchema } from "../db/schema";
import type { TenantScope } from "./scope";
import { scopedTable } from "./scoped";

const leadRows = scopedTable(leads, {
  scopeKey: "tenantId",
  insertSchema: leadInsertSchema,
  updateSchema: leadUpdateSchema,
});

const isDuplicate = (error: unknown) => {
  for (let e = error; e instanceof Error; e = e.cause) {
    if (/UNIQUE constraint failed: leads\./.test(e.message)) return true;
  }
  return false;
};

// Stores an email given at the resource's email gate. One already stored there is left as it is,
// and the caller is not told: the visitor must not learn who submitted before. The caller has
// checked that the resource belongs to the scope. Throws if the resource was deleted meanwhile (the
// foreign key refuses the row), so no unlock is granted for a lead that was not kept.
export async function saveLead(scope: TenantScope, db: Db, resourceId: string, email: string) {
  try {
    await leadRows.insert(scope, db, { resourceId, email });
  } catch (error) {
    if (isDuplicate(error)) return;
    // Drizzle's error quotes the query's values, so it must not reach a log.
    // oxlint-disable-next-line eslint/preserve-caught-error -- the cause holds the email
    throw new Error("Saving a lead failed");
  }
}
