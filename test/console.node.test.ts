// Errors reach the log only through app/server/log.ts, which redacts them.
import ts from "typescript";
import { describe, expect, it } from "vitest";

const HELPER = "/app/server/log.ts";
const sources = import.meta.glob<string>(
  ["/app/**/*.{ts,tsx,mts,js,jsx,mjs}", "/workers/**/*.{ts,tsx,mts,js,jsx,mjs}"],
  { query: "?raw", import: "default", eager: true },
);

// Every use of the name `console`, so an alias or `globalThis.console` counts too; comments and
// strings do not.
function findConsole(path: string, code: string): string[] {
  const source = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && node.text === "console") {
      found.push(`${path}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("console use", () => {
  it("is limited to the log helper", () => {
    expect(Object.keys(sources)).toContain("/workers/app.ts");
    const found = Object.entries(sources).flatMap(([path, code]) => findConsole(path, code));
    expect(found.filter((at) => !at.startsWith(`${HELPER}:`))).toEqual([]);
    expect(found).not.toEqual([]);
  });

  it("is found in calls and aliases, not in comments or strings", () => {
    const code =
      '// console.log(1)\n"console.log(1)";\nconsole.warn(1);\nconst { error } = console;';
    expect(findConsole("x.ts", code)).toEqual(["x.ts:3", "x.ts:4"]);
  });
});
