// BlockNote loads only on the dashboard editor route (SPEC §3, §8): no route reaches it through a
// static import, so it stays out of every route's chunk and out of the server build.
import { describe, expect, it } from "vitest";

const sources = import.meta.glob<string>("/app/**/*.{ts,tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
});

const EDITOR = "/app/components/editor/block-editor.client.tsx";
// `import x from "y"`, `export * from "y"` and the side-effect form `import "y"`.
const STATIC_IMPORT = /^\s*(?:import|export)\s(?:[^;]*?from\s+)?["']([^"']+)["']/gm;
const DYNAMIC_IMPORT = /import\(\s*["']([^"']+)["']\s*\)/g;

// A source path for an import specifier, or the bare package name.
function resolve(from: string, specifier: string): string {
  let base: string;
  if (specifier.startsWith("~/")) base = `/app/${specifier.slice(2)}`;
  else if (specifier.startsWith(".")) base = new URL(specifier, `file://${from}`).pathname;
  else return specifier;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) {
    if (candidate in sources) return candidate;
  }
  return base;
}

const staticImports = (path: string) =>
  [...(sources[path] ?? "").matchAll(STATIC_IMPORT)].map((m) => resolve(path, m[1]));

// Every module a file pulls in through static imports, itself included.
function staticGraph(entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    if (seen.has(path)) continue;
    seen.add(path);
    if (path in sources) queue.push(...staticImports(path));
  }
  return seen;
}

const entries = Object.keys(sources).filter(
  (path) => path === "/app/root.tsx" || path.startsWith("/app/routes/"),
);

describe("fflate", () => {
  it("is only ever imported dynamically, by the dashboard's bundle builder", () => {
    const users = Object.keys(sources).filter((path) => sources[path].includes('"fflate"'));
    expect(users).toEqual(["/app/components/editor/build-bundle.ts"]);
    expect(staticImports(users[0])).not.toContain("fflate");
    expect([...sources[users[0]].matchAll(DYNAMIC_IMPORT)].map((m) => m[1])).toEqual(["fflate"]);
    const reaching = entries.filter((entry) => staticGraph(entry).has(users[0]));
    expect(reaching).toEqual(["/app/routes/resource.tsx"]);
  });
});

describe("editor chunk", () => {
  it("finds the root, the routes and the editor", () => {
    expect(entries).toContain("/app/root.tsx");
    expect(entries).toContain("/app/routes/resource.tsx");
    expect(Object.keys(sources)).toContain(EDITOR);
    expect(staticImports(EDITOR)).toContain("@blocknote/react");
  });

  it("sees every form of static import, side-effect imports included", () => {
    const source = [
      'import "./a.css";',
      'import b from "./b";',
      'import { c } from "./c";',
      'export * from "./d";',
      'import type { E } from "./e";',
      "import(`./dynamic`);",
      'export const f = "./not-an-import";',
    ].join("\n");
    expect([...source.matchAll(STATIC_IMPORT)].map((m) => m[1])).toEqual([
      "./a.css",
      "./b",
      "./c",
      "./d",
      "./e",
    ]);
  });

  it("is not statically imported by the root or any route", () => {
    const leaks = entries.flatMap((entry) =>
      [...staticGraph(entry)]
        .filter((path) => path === EDITOR || path.startsWith("@blocknote/"))
        .map((path) => `${entry} -> ${path}`),
    );
    expect(leaks).toEqual([]);
  });

  it("stays out of the visitor renderer, which sets no raw HTML", () => {
    const renderer = "/app/components/blocks/block-renderer.tsx";
    const graph = [...staticGraph(renderer)];
    expect(graph).toContain("/app/components/blocks/copy-button.tsx");
    expect(
      graph.filter((path) => path.startsWith("@blocknote/") || path.includes("/editor/")),
    ).toEqual([]);
    expect(graph.flatMap((path) => [...(sources[path] ?? "").matchAll(DYNAMIC_IMPORT)])).toEqual(
      [],
    );
    expect(graph.filter((path) => sources[path]?.includes("dangerouslySetInnerHTML"))).toEqual([]);
  });

  it("is imported dynamically by the resource page's editor only", () => {
    const importers = Object.keys(sources).filter((path) =>
      [...sources[path].matchAll(DYNAMIC_IMPORT)].some((m) => resolve(path, m[1]) === EDITOR),
    );
    expect(importers).toEqual(["/app/components/editor/resource-editor.tsx"]);
    expect(staticGraph("/app/routes/resource.tsx")).toContain(importers[0]);
    // BlockNote itself is imported only by the editor and the .client modules it pulls in.
    const blocknote = Object.keys(sources).filter((path) => /["']@blocknote\//.test(sources[path]));
    expect(blocknote).toContain(EDITOR);
    const editorGraph = staticGraph(EDITOR);
    expect(
      blocknote.filter((path) => !path.endsWith(".client.tsx") || !editorGraph.has(path)),
    ).toEqual([]);
  });
});
