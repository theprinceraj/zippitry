// Fixture for tenant-access.node.test.ts: every way this file reaches `tenants` or `resources`
// must be reported when it sits outside app/server/repo/**. It is read as text, never run.
import { sql } from "drizzle-orm";

import type { Db } from "~/server/db/client";
import * as schema from "~/server/db/schema";
import { tenants as t, users } from "~/server/db/schema";

export const all = (db: Db) => db.select().from(t);
export const one = (db: Db) => db.query.tenants.findFirst();
export const lazy = () => import("~/server/db/schema");
export { schema, users };
export const prepared = (d1: D1Database) => d1.prepare("SELECT * FROM tenants WHERE id = ?");
export const executed = (d1: D1Database) => d1.exec("DELETE FROM resources");
export const tagged = (db: Db, id: string) =>
  db.run(sql`UPDATE "tenants" SET status = 'deleted' WHERE id = ${id}`);
export const rawSql = () => sql.raw("select count(*) from resources");
export const destructured = (db: Db) => {
  const { tenants } = db.query;
  return tenants.findMany();
};
export const aliased = (db: Db) => {
  const q = db.query;
  return q.resources.findMany();
};
export const fullSchema = (db: Db) => db._.fullSchema;
export const internalSchema = (db: Db) => db._.schema;
const SELECT_TENANTS = "SELECT * FROM tenants";
export const constant = (d1: D1Database) => d1.prepare(SELECT_TENANTS);
export const run = (db: Db) => db.run("DELETE FROM resources");
export const many = (db: Db) => db.all(`SELECT id FROM tenants`);
export const single = (db: Db) => db.get(SELECT_TENANTS);
export const rows = (db: Db) => db.values("SELECT slug FROM resources");
export const nested = (db: Db) => {
  const {
    query: { resources },
  } = db;
  return resources.findMany();
};
