import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";

const root = path.dirname(fileURLToPath(import.meta.url));

describe("ACP SDK upgrade contracts", () => {
  const fixtures = ["routed-closure", "v2-extensible-unions"].map(name => ({
    name, file: path.join(root, "fixtures", `acp-sdk-${name}.ts`),
  }));
  let diagnostics: readonly ts.Diagnostic[];
  beforeAll(() => {
    const program = ts.createProgram(fixtures.map(fixture => fixture.file), {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    });
    diagnostics = ts.getPreEmitDiagnostics(program);
  }, 20_000);
  for (const fixture of fixtures) {
    it(`typechecks ${fixture.name}`, () => {
      const unrelated = fixtures.find(other => other !== fixture)!;
      const errors = diagnostics.filter(diagnostic => diagnostic.file?.fileName !== unrelated.file).map(diagnostic => ({
        code: diagnostic.code,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
      }));
      expect(errors).toEqual([]);
    });
  }
});
