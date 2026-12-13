// Finds code that reaches a tenant-owned table without going through app/server/repo/**
// (SPEC §4, CLAUDE.md "Tenant scope on every tenant query"). Used by tenant-access.node.test.ts.
import ts from "typescript";

const SCHEMA_MODULE = "app/server/db/schema";
// The schema and client live in db/; tests seed and assert on tables directly.
const ALLOWED = [/^app\/server\/repo\//, /^app\/server\/db\//, /^test\//];

// A module specifier as a repo-relative path without extension, or null for packages.
function resolveSpecifier(fromPath: string, specifier: string): string | null {
  let parts: string[];
  if (specifier.startsWith("~/")) parts = ["app", ...specifier.slice(2).split("/")];
  else if (specifier.startsWith("."))
    parts = [...fromPath.split("/").slice(0, -1), ...specifier.split("/")];
  else return null;
  const out: string[] = [];
  for (const part of parts) {
    if (part === "..") out.pop();
    else if (part !== "." && part !== "") out.push(part);
  }
  return out.join("/").replace(/\.(ts|tsx|js)$/, "");
}

export function findTenantAccess(path: string, code: string, tenantTables: Set<string>): string[] {
  if (ALLOWED.some((re) => re.test(path))) return [];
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

  // Type-only imports (`import type { tenants }` for `typeof tenants.$inferSelect`) are erased
  // at compile time and cannot reach the table, so they are allowed.
  // Not caught: a file in an allowed folder re-exporting a table under another module path.
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && isSchema(node.moduleSpecifier)) {
      const clause = node.importClause;
      const bindings = clause?.isTypeOnly ? undefined : clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) report(node, "imports the whole schema");
      if (bindings && ts.isNamedImports(bindings)) {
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
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      isSchema(node.arguments[0])
    ) {
      report(node, "imports the schema dynamically");
    } else if (
      ts.isPropertyAccessExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "query" &&
      tenantTables.has(node.name.text)
    ) {
      report(node, `queries tenant table \`${node.name.text}\` via db.query`);
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "query" &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      tenantTables.has(node.argumentExpression.text)
    ) {
      report(node, `queries tenant table \`${node.argumentExpression.text}\` via db.query`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
