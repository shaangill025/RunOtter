import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import { checkFile, checkManifest, findPackages } from "./boundaries.ts";
import { buildTrace, render } from "./trace.ts";

const spec = "| RUN-1 | A task. |\n| RUN-2 | A tree. |\n";
const code = (text: string) => [{ path: "packages/x/src/a.ts", text }];
const tests = (text: string) => [{ path: "packages/x/test/a.test.ts", text }];

describe("QLT-2 trace check", () => {
  it("accepts an implemented ID that a test names", () => {
    const t = buildTrace(spec, code("// @req RUN-1\n"), tests('it("RUN-1 works", f)'));
    expect(t.errors).toEqual([]);
    expect(render(t)).toContain("| RUN-1 | `packages/x/src/a.ts` | `packages/x/test/a.test.ts: RUN-1 works` |");
  });
  it("refuses an implemented ID with no test", () => {
    expect(buildTrace(spec, code("// @req RUN-1, RUN-2\n"), tests('it("RUN-1", f)')).errors).toHaveLength(1);
  });
  it("refuses a test ID with no code, and an ID that SPEC.md does not contain", () => {
    expect(buildTrace(spec, code(""), tests('it("RUN-1", f)')).errors).toHaveLength(1);
    expect(buildTrace(spec, code("// @req RUN-9\n"), tests('it("RUN-9", f)')).errors).toEqual(["RUN-9 is not in SPEC.md"]);
  });
});

describe("QLT-7 boundary check", () => {
  it.each([
    ['import { x } from "../testing/fakes.ts";', "src/a.ts"],
    ['import { x } from "../../test/helper.ts";', "src/run/a.ts"],
    ['export * from "@harness/contracts/testing";', "src/a.ts"],
    ['const v = await import("vitest");', "src/a.ts"],
  ])("refuses %s in %s", (text, path) => {
    expect(checkFile("contracts", path, text, ["zod"])).toHaveLength(1);
  });
  it("accepts src files, node modules, and declared dependencies", () => {
    const text = 'import { z } from "zod";\nimport { h } from "node:crypto";\nimport { a } from "../formats/hash.ts";';
    expect(checkFile("contracts", "src/run/a.ts", text, ["zod"])).toEqual([]);
  });
  it("finds the packages in packages/engines and examines them with the rules of engines", () => {
    expect(findPackages(join(import.meta.dirname, "../packages"))).toEqual(expect.arrayContaining(["contracts", "engines/own-loop"]));
    expect(checkManifest("engines/own-loop", { dependencies: { "@harness/contracts": "*" } })).toEqual([]);
    expect(checkManifest("engines/own-loop", { dependencies: { "@harness/gateway": "*" } })).toHaveLength(1);
  });
  it.each([
    ["src/gate/a.ts", 'import { a } from "../log/index.ts";', 0],
    ["src/control/a.ts", 'import { a } from "../sandbox/index.ts";', 0],
    ["src/sandbox/a.ts", 'import { a } from "./b.ts";', 0],
    ["src/sandbox/a.ts", 'import { a } from "../log/index.ts";', 1],
    ["src/log/a.ts", 'import { a } from "../control/index.ts";', 1],
    ["src/new/a.ts", "", 1],
    ["src/log/a.ts", 'import { DatabaseSync } from "node:sqlite";', 0],
    ["src/control/a.ts", 'import { DatabaseSync } from "node:sqlite";', 1],
    ["src/worktree/a.ts", 'execFile("git", ["status"]);', 1],
  ])("examines the folders of the runtime: %s with %s", (path, text, errors) => {
    expect(checkFile("runtime", path, text, [])).toHaveLength(errors);
  });
  it("refuses test tools and wrong directions in a manifest", () => {
    expect(checkManifest("contracts", { dependencies: { vitest: "1" } })).toHaveLength(1);
    expect(checkManifest("repo-harness", { dependencies: { "@harness/runtime": "*" } })).toHaveLength(1);
    expect(checkManifest("runtime", { dependencies: { "@harness/contracts": "*" } })).toEqual([]);
    expect(checkManifest("runtime", { dependencies: { "@harness/engine-codex": "*" } })).toHaveLength(1);
    expect(checkManifest("new-package", {})).toHaveLength(1);
  });
});

describe("repository rules", () => {
  const root = join(import.meta.dirname, "..");
  const read = (f: string) => readFileSync(join(root, f), "utf8");

  it("QLT-1 strict mode is on and the lint rules refuse the type any", async () => {
    expect(read("tsconfig.base.json")).toContain('"strict": true');
    const config: unknown = await new ESLint({ cwd: root }).calculateConfigForFile("packages/contracts/src/index.ts");
    expect(config).toMatchObject({ rules: { "@typescript-eslint/no-explicit-any": [2] } });
  });
  it("QLT-3 CI runs lint, types, and tests", () => {
    for (const step of ["pnpm lint", "pnpm typecheck", "pnpm test"]) expect(read(".github/workflows/ci.yml")).toContain(step);
  });
  it("SEC-4 CI runs a dependency audit and a secret scan", () => {
    expect(read(".github/workflows/ci.yml")).toMatch(/pnpm audit[\s\S]*gitleaks" git/);
  });
  it("QLT-6 each threat has a control and a requirement ID", () => {
    const rows = read("docs/threat-model.md").split("\n").filter((l) => /^\| T\d+ /.test(l));
    expect(rows.length).toBeGreaterThan(20);
    for (const r of rows) {
      const cells = r.split("|").map((c) => c.trim());
      expect(cells[4], r).not.toBe("");
      expect(cells[5], r).toMatch(/[A-Z]{2,4}-\d+/);
    }
  });
});
