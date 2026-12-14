// Fixture for tenant-access.node.test.ts: every way this file reaches `tenants` must be reported
// when it sits outside app/server/repo/**. It is read as text, never run.
import type { Db } from "~/server/db/client";
import * as schema from "~/server/db/schema";
import { tenants as t, users } from "~/server/db/schema";

export const all = (db: Db) => db.select().from(t);
export const one = (db: Db) => db.query.tenants.findFirst();
export const lazy = () => import("~/server/db/schema");
export { schema, users };
