# ADR-0003: DB types come from the Drizzle schema; Zod validates input and JSON columns

Date: 2026-12-12 · Status: accepted

## Context

Agents will add tables issue by issue (SPEC §5). Without a fixed pattern each one invents its own types, DTOs and validation, and they drift from the schema. Some columns hold JSON whose shape matters for security: `resources.gates` decides what a visitor must do before content unlocks, and `resources.blocks` is rendered to every visitor. Drizzle's `text({ mode: 'json' }).$type<T>()` is only a compile-time cast: nothing checks the stored value.

Templates built on Mongoose generate Zod files from schemas with a script. Drizzle doesn't need that, because its schema is already TypeScript.

## Decision

- **The Drizzle schema is the single source of truth.** Row types come from `typeof table.$inferSelect` and `$inferInsert`. No codegen step, no generated type files, no handwritten row interfaces.
- **Zod schemas are derived, not written twice.** `drizzle-zod` (`createSelectSchema`, `createInsertSchema`, `createUpdateSchema`) builds them from the tables. Callers refine them (`.pick`, `.extend`) for forms and API input. When we move to Drizzle 1.0, switch to its built-in `drizzle-orm/zod` and remove the package.
- **Every JSON column has a Zod schema, and writes go through it.** The column's TypeScript type is `z.infer` of that schema, so the two cannot drift. The repo layer parses the value on insert and update and rejects invalid shapes. Reads trust the DB.
- **Enum values are defined once** as `as const` arrays (e.g. `RESOURCE_STATUSES`) in the schema module. The Drizzle column (`text({ enum })`), the Zod schema and the UI all import that array.
- **Repo functions use Drizzle's types.** No custom query or select DSL. Tenant repo functions take `TenantScope` first (SPEC §4).

## Consequences

- Adds one runtime dependency, `drizzle-zod`, which is small and maintained by the Drizzle team.
- A bad JSON value fails at write time with a clear error instead of breaking a public page later.
- Each issue that adds a JSON column also adds its Zod schema and a test that an invalid value is rejected.
