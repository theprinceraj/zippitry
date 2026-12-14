// Test-only types (`cloudflare:test`, `Env.TEST_MIGRATIONS`) must not reach app or worker code.
import ts from "typescript";
import { describe, expect, it } from "vitest";

function parse(configFile: string) {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configFile,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (d) => {
        throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
      },
    },
  );
  if (!parsed) throw new Error(`cannot parse ${configFile}`);
  const root = ts.sys.getCurrentDirectory().replaceAll("\\", "/");
  return {
    types: parsed.options.types ?? [],
    files: parsed.fileNames.map((f) => f.replaceAll("\\", "/").replace(`${root}/`, "")),
  };
}

describe("tsconfig split", () => {
  it("keeps test files and test-only types out of the app's project", () => {
    const app = parse("tsconfig.cloudflare.json");
    expect(app.files.some((f) => f.startsWith("test/"))).toBe(false);
    expect(app.files).toContain("app/server/db/schema.ts");
    expect(app.types).not.toContain("@cloudflare/vitest-plugin/types");
  });

  it("gives test/** its own project with the test-only types", () => {
    const tests = parse("tsconfig.test.json");
    expect(tests.files).toContain("test/setup.ts");
    expect(tests.types).toContain("@cloudflare/vitest-plugin/types");
  });
});
