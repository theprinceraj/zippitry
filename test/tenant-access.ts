// Finds code that reaches a tenant-owned table without going through app/server/repo/**
// (SPEC §4, CLAUDE.md "Tenant scope on every tenant query"). Used by tenant-access.node.test.ts.
import ts from "typescript";

const SCHEMA_MODULE = "app/server/db/schema";
const EXTENSION = /\.(ts|tsx|mts|js|jsx|mjs)$/;
// Repo functions and the db client use tenant tables directly; tests seed and assert on them.
const REPO = [/^app\/server\/repo\//, /^app\/server\/db\//];
// SQL that names a table right after one of these keywords, so prose or a regex `.exec("...")`
// that merely contains the word does not count.
const sqlNames = (table: string) =>
  new RegExp(`\\b(?:from|join|into|update|table)\\s+[\`"'[]?${table}\\b`, "i");

// A module specifier as a repo-relative path without extension, or null for packages.
function resolveSpecifier(fromPath: string, specifier: string): string | null {
  let parts: string[];
  if (specifier.startsWith("~/")) parts = ["app", ...specifier.slice(2).split("/")];
  else if (specifier.startsWith("/")) parts = specifier.split("/");
  else if (specifier.startsWith("."))
    parts = [...fromPath.split("/").slice(0, -1), ...specifier.split("/")];
  else return null;
  const out: string[] = [];
  for (const part of parts) {
    if (part === "..") out.pop();
    else if (part !== "." && part !== "") out.push(part);
  }
  return out.join("/").replace(EXTENSION, "");
}

// D1 and Drizzle methods that take SQL text: `env.DB.prepare`/`exec`, `db.run/all/get/values`.
const SQL_METHODS = new Set(["prepare", "exec", "run", "all", "get", "values"]);

// The text of every string literal in an expression, so `"FROM " + "tenants"`, template literals
// with `${}` values and same-file `const` strings are read as the SQL they build. Tagged
// templates and calls are skipped: they are checked on their own.
function stringText(
  node: ts.Node,
  consts: Map<string, ts.Expression>,
  seen = new Set<string>(),
): string {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node))
    return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" ");
  if (ts.isTaggedTemplateExpression(node) || ts.isCallExpression(node)) return "";
  const init = ts.isIdentifier(node) ? consts.get(node.text) : undefined;
  if (init && ts.isIdentifier(node) && !seen.has(node.text))
    return stringText(init, consts, new Set(seen).add(node.text));
  let out = "";
  ts.forEachChild(node, (child) => {
    out += stringText(child, consts, seen);
  });
  return out;
}

// `(db as Db).query!` is still `db.query`.
function unwrap(node: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node)
  )
    node = node.expression;
  return node;
}

export function findTenantAccess(path: string, code: string, tenantTables: Set<string>): string[] {
  if (path.startsWith("test/") || path.replace(EXTENSION, "") === SCHEMA_MODULE) return [];
  // Files in the repo folders may use tenant tables but must not re-export them: a barrel would
  // hand every other file a module path this scan does not know.
  const inRepo = REPO.some((re) => re.test(path));
  const source = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const report = (node: ts.Node, what: string) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart());
    found.push(`${path}:${line + 1} ${what}`);
  };
  const isSchema = (spec: ts.Expression | undefined) =>
    spec !== undefined &&
    ts.isStringLiteralLike(spec) &&
    resolveSpecifier(path, spec.text) === SCHEMA_MODULE;

  // Local names bound to `db.query` (`const q = db.query`, `const { query } = db`), to schema
  // imports (`import * as schema`, `import { tenants as t }`), to drizzle-orm's `sql` tag
  // (`import { sql as s }`) and to `const` initializers (for SQL kept in a constant).
  const queryAliases = new Set<string>();
  const schemaImports = new Map<string, string | null>();
  const sqlTags = new Set(["sql"]);
  const consts = new Map<string, ts.Expression>();
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name) && isQueryAccess(node.initializer))
        queryAliases.add(node.name.text);
      if (
        ts.isIdentifier(node.name) &&
        ts.isVariableDeclarationList(node.parent) &&
        node.parent.flags & ts.NodeFlags.Const
      )
        consts.set(node.name.text, node.initializer);
      if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          const key = el.propertyName ?? el.name;
          if (ts.isIdentifier(key) && key.text === "query" && ts.isIdentifier(el.name))
            queryAliases.add(el.name.text);
        }
      }
    } else if (ts.isImportDeclaration(node) && isSchema(node.moduleSpecifier)) {
      const bindings = node.importClause?.isTypeOnly ? undefined : node.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) schemaImports.set(bindings.name.text, null);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements)
          if (!el.isTypeOnly) schemaImports.set(el.name.text, (el.propertyName ?? el.name).text);
      }
    } else if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text.startsWith("drizzle-orm")
    ) {
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements)
          if ((el.propertyName ?? el.name).text === "sql") sqlTags.add(el.name.text);
      }
    }
    ts.forEachChild(node, collect);
  };
  const isQueryAccess = (expr: ts.Expression): boolean => {
    const node = unwrap(expr);
    return (
      (ts.isPropertyAccessExpression(node) && node.name.text === "query") ||
      (ts.isIdentifier(node) && queryAliases.has(node.text))
    );
  };
  // `sql`, an alias of it, or `<namespace>.sql`.
  const isSqlTag = (node: ts.Expression) =>
    (ts.isIdentifier(node) && sqlTags.has(node.text)) ||
    (ts.isPropertyAccessExpression(node) &&
      node.name.text === "sql" &&
      ts.isIdentifier(node.expression));
  // `const { tenants } = db.query`, and `{ query: { tenants } }` nested in any pattern.
  const reportQueryBinding = (pattern: ts.ObjectBindingPattern, fromQuery: boolean) => {
    for (const el of pattern.elements) {
      const key = el.propertyName ?? el.name;
      const text = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : undefined;
      if (fromQuery && text !== undefined && tenantTables.has(text))
        report(el, `queries tenant table \`${text}\` via db.query`);
      if (ts.isObjectBindingPattern(el.name)) reportQueryBinding(el.name, text === "query");
    }
  };
  const reportSql = (node: ts.Node) => {
    const text = stringText(node, consts);
    for (const table of tenantTables)
      if (sqlNames(table).test(text)) report(node, `runs raw SQL on tenant table \`${table}\``);
  };
  // A local `export { name }` / `export default name` of something imported from the schema.
  const reportLocalExport = (node: ts.Node, local: string) => {
    if (!schemaImports.has(local)) return;
    const table = schemaImports.get(local);
    if (table === null) report(node, "re-exports the whole schema");
    else if (table !== undefined && tenantTables.has(table))
      report(node, `re-exports tenant table \`${table}\``);
  };

  // Type-only imports (`import type { tenants }` for `typeof tenants.$inferSelect`) are erased
  // at compile time and cannot reach the table, so they are allowed.
  const visitRepo = (node: ts.Node) => {
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && !node.moduleSpecifier) {
      const clause = node.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        for (const el of clause.elements)
          if (!el.isTypeOnly) reportLocalExport(el, (el.propertyName ?? el.name).text);
      }
    } else if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression)) {
      reportLocalExport(node, node.expression.text);
    }
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && isSchema(node.moduleSpecifier)) {
      const clause = node.importClause;
      const bindings = clause?.isTypeOnly ? undefined : clause?.namedBindings;
      if (!inRepo && bindings && ts.isNamespaceImport(bindings))
        report(node, "imports the whole schema");
      if (!inRepo && bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const name = (el.propertyName ?? el.name).text;
          if (!el.isTypeOnly && tenantTables.has(name))
            report(el, `imports tenant table \`${name}\``);
        }
      }
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && isSchema(node.moduleSpecifier)) {
      const clause = node.exportClause;
      if (!clause || ts.isNamespaceExport(clause)) report(node, "re-exports the whole schema");
      else {
        for (const el of clause.elements) {
          const name = (el.propertyName ?? el.name).text;
          if (!el.isTypeOnly && tenantTables.has(name))
            report(el, `re-exports tenant table \`${name}\``);
        }
      }
    } else if (inRepo) {
      visitRepo(node);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      isSchema(node.arguments[0])
    ) {
      report(node, "imports the schema dynamically");
    } else if (
      ts.isPropertyAccessExpression(node) &&
      isQueryAccess(node.expression) &&
      tenantTables.has(node.name.text)
    ) {
      report(node, `queries tenant table \`${node.name.text}\` via db.query`);
    } else if (
      ts.isElementAccessExpression(node) &&
      isQueryAccess(node.expression) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      tenantTables.has(node.argumentExpression.text)
    ) {
      report(node, `queries tenant table \`${node.argumentExpression.text}\` via db.query`);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer
    ) {
      reportQueryBinding(node.name, isQueryAccess(node.initializer));
    } else if (
      ts.isPropertyAccessExpression(node) &&
      (node.name.text === "fullSchema" || node.name.text === "schema") &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "_"
    ) {
      report(node, `reads the schema via \`._.${node.name.text}\``);
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.arguments[0] !== undefined &&
      (SQL_METHODS.has(node.expression.name.text) ||
        (node.expression.name.text === "raw" && isSqlTag(node.expression.expression)))
    ) {
      reportSql(node.arguments[0]);
    } else if (ts.isTaggedTemplateExpression(node) && isSqlTag(node.tag)) {
      reportSql(node.template);
    }
    ts.forEachChild(node, visit);
  };
  collect(source);
  visit(source);
  return found;
}

const SCOPE_TYPE = /\b(?:Scope|TenantScope|PlatformScope|HandleScope)\b/;
// Functions in the repo folder that take a scope and never read it, whatever the parameter is called:
// they would run unscoped while their signature says otherwise. A platform job reads it with
// assertPlatform.
export function findIgnoredScopes(path: string, code: string): string[] {
  if (!path.startsWith("app/server/repo/")) return [];
  const source = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const mentions = (node: ts.Node, name: string): boolean =>
    (ts.isIdentifier(node) && node.text === name) ||
    (ts.forEachChild(node, (child) => mentions(child, name) || undefined) ?? false);
  const visit = (node: ts.Node) => {
    if (ts.isFunctionLike(node) && "body" in node && node.body) {
      for (const { name, type } of node.parameters) {
        if (!type || !SCOPE_TYPE.test(type.getText()) || !ts.isIdentifier(name)) continue;
        if (mentions(node.body, name.text)) continue;
        const { line } = source.getLineAndCharacterOfPosition(name.getStart());
        found.push(`${path}:${line + 1} ignores its scope`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
