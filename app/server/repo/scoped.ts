// The scoped repository helper (SPEC §4, ADR-0003). Every select, update and delete on a
// tenant table ANDs in `scopeColumn = scope.tenantId`; every insert stamps it. Callers can't
// pass the scope column: it is removed from the input types and overwritten at runtime.
// No method returns a builder: its `.where()` (or `$dynamic().where()`) would replace the tenant
// filter. All run their query and return rows, except `statement`, whose type hides the builder.
import { and, eq, getTableColumns, sql, type SQL } from "drizzle-orm";
import type { SelectResultFields } from "drizzle-orm/query-builders/select.types";
import type { RunnableQuery } from "drizzle-orm/runnable-query";
import type {
  SelectedFields,
  SQLiteColumn,
  SQLiteSelect,
  SQLiteTable,
} from "drizzle-orm/sqlite-core";
import type { z } from "zod";

import type { Db } from "../db/client";
import { tenants } from "../db/schema";
import {
  type HandleScope,
  isHandleScope,
  type Scope,
  scopeTenantId,
  type TenantScope,
} from "./scope";

type ColumnKey<T extends SQLiteTable> = keyof T["_"]["columns"] & string;

export type ScopedTableConfig<T extends SQLiteTable, K extends ColumnKey<T>> = {
  // `tenantId` on tenant-owned tables; `id` on `tenants`, whose own row is the tenant.
  scopeKey: K;
  // ADR-0003 write schemas, required: every insert/update is parsed (and stripped) by them.
  // Typed against the table, so another table's schema does not compile. The update type is
  // Partial<> spelled out: oxlint reads Partial of a generic row as `{}`.
  insertSchema: z.ZodType<T["$inferInsert"]>;
  updateSchema: z.ZodType<{ [C in keyof T["$inferInsert"]]?: T["$inferInsert"][C] }>;
};

export type SelectOptions = {
  where?: SQL;
  groupBy?: (SQL | SQLiteColumn)[];
  orderBy?: (SQL | SQLiteColumn)[];
  limit?: number;
  offset?: number;
};

// A read to run in `db.batch`. The type hides the builder, so its filter cannot be replaced.
export type Statement<Row> = RunnableQuery<Row[], "sqlite">;

// Applied inside the helper only; the dynamic builder never reaches a caller.
function applyOptions<Q extends SQLiteSelect>(query: Q, opts: SelectOptions): Q {
  if (opts.groupBy?.length) query.groupBy(...opts.groupBy);
  if (opts.orderBy?.length) query.orderBy(...opts.orderBy);
  // SQLite needs a LIMIT before OFFSET, so an offset alone gets an unbounded limit.
  if (opts.offset !== undefined) {
    query.limit(opts.limit ?? Number.MAX_SAFE_INTEGER).offset(opts.offset);
  } else if (opts.limit !== undefined) query.limit(opts.limit);
  return query;
}

// Zod objects strip unknown keys, so extra input never reaches the table.
function parse(schema: z.ZodType, values: object): Record<string, unknown> {
  const parsed: unknown = schema.parse(values);
  if (typeof parsed !== "object" || parsed === null)
    throw new TypeError("write schema must parse to an object");
  return Object.assign<Record<string, unknown>, object>({}, parsed);
}

export function scopedTable<T extends SQLiteTable, K extends ColumnKey<T>>(
  table: T,
  { scopeKey, insertSchema, updateSchema }: ScopedTableConfig<T, K>,
) {
  type Insert = Omit<T["$inferInsert"], K>;
  type Update = Partial<Omit<T["$inferInsert"], K>>;
  const scopeColumn = getTableColumns(table)[scopeKey];

  const scoped = (scope: Scope, where?: SQL) => {
    const tenantId = scopeTenantId(scope);
    // Bracket the caller's filter: a raw `sql` "a or b" would otherwise bind looser than AND.
    const filter = where && sql`(${where})`;
    return tenantId === null ? filter : and(eq(scopeColumn, tenantId), filter);
  };

  return {
    select: async (scope: Scope, db: Db, opts: SelectOptions = {}) =>
      applyOptions(db.select().from(table).where(scoped(scope, opts.where)).$dynamic(), opts),

    // A partial select: Drizzle infers the row type from `fields`.
    selectFields: <F extends SelectedFields>(
      scope: Scope,
      db: Db,
      fields: F,
      opts: SelectOptions = {},
    ) => {
      const run = (where?: SQL) => {
        const query = db.select(fields).from(table).where(where);
        // Same query at runtime; typed from the static builder so `fields` drives the row type.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
        return applyOptions(query.$dynamic(), opts).execute() as ReturnType<typeof query.execute>;
      };
      try {
        return run(scoped(scope, opts.where));
      } catch (error) {
        // Reject, like the other methods, instead of throwing synchronously.
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },

    // A partial select that is not run yet, so one `db.batch` (one round trip, one transaction)
    // can hold several. The only method that takes a HandleScope.
    statement: <F extends SelectedFields>(
      scope: Scope | HandleScope,
      db: Db,
      fields: F,
      opts: SelectOptions = {},
    ) => {
      const where = isHandleScope(scope)
        ? and(
            sql`${scopeColumn} = (select ${tenants.id} from ${tenants} where ${tenants.handle} = ${scope.handle})`,
            opts.where && sql`(${opts.where})`,
          )
        : scoped(scope, opts.where);
      const query = applyOptions(db.select(fields).from(table).where(where).$dynamic(), opts);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same rows, builder hidden
      return query as unknown as Statement<SelectResultFields<F>>;
    },

    // Tenant scope only: a platform job inserts into a tenant by building that tenant's scope.
    insert: async (scope: TenantScope, db: Db, values: Insert) => {
      const tenantId = scopeTenantId(scope);
      if (tenantId === null) throw new TypeError("insert needs a tenant scope");
      const row = parse(insertSchema, { ...values, [scopeKey]: tenantId });
      row[scopeKey] = tenantId;
      return db
        .insert(table)
        .values(row as T["$inferInsert"])
        .returning();
    },

    update: async (scope: Scope, db: Db, set: Update, where?: SQL) => {
      const row = parse(updateSchema, set);
      delete row[scopeKey];
      if (Object.keys(row).length === 0) throw new TypeError("update has no columns to set");
      return db
        .update(table)
        .set(row as T["$inferInsert"])
        .where(scoped(scope, where))
        .returning();
    },

    delete: async (scope: Scope, db: Db, where?: SQL) =>
      db.delete(table).where(scoped(scope, where)).returning(),
  };
}
