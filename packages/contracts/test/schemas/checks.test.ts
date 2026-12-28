import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { VERIFY_EXIT, checksFormat, reservedCheckIds, verifyReportFormat, verifyResult } from "../../src/index.ts";
import { makeVerifyReport } from "../../testing/index.ts";

const spec = readFileSync(join(import.meta.dirname, "../../../../SPEC.md"), "utf8");
const example = () => {
  const block = /^```yaml\n(# \.harness\/checks\.yaml[\s\S]*?)^```/m.exec(spec)?.[1];
  if (block === undefined) throw new Error("SPEC.md has no example of checks.yaml");
  return parse(block) as Record<string, unknown>;
};
const check = { id: "types", run: ["pnpm", "typecheck"], exit: 0, seconds: 300 };
const minimal = { schema_version: 2, test_files: ["**/*.test.ts"], checks: [check] };
const accepts = (v: unknown) => { try { checksFormat.write(v); return true; } catch { return false; } };

describe("checks.yaml", () => {
  it("REPO-2 the example of SPEC.md is valid, and the optional lists are empty by default", () => {
    expect(checksFormat.write(example()).verify[0]?.script).toBe("invoice-view.mjs");
    expect(checksFormat.write(minimal)).toMatchObject({ env: [], setup: [], verify: [], proofs: [], modules: [] });
  });

  it("REPO-2 refuses a file with no root check, no test files, or an unknown field", () => {
    const module = { name: "m", paths: ["a/**"], checks: [check] };
    expect(accepts(minimal)).toBe(true);
    for (const bad of [{ checks: [] }, { checks: [], modules: [module] }, { test_files: [] }, { skip: true }, { schema_version: 3 }])
      expect(accepts({ ...minimal, ...bad }), JSON.stringify(bad)).toBe(false);
  });

  it("REPO-2 a command is a list of words with an exit code and a time limit", () => {
    for (const bad of [{ run: "pnpm test" }, { run: [] }, { run: ["a\0b"] }, { run: [""] }, { exit: 256 }, { exit: -1 }, { seconds: 0 }, { seconds: undefined }, { exit: undefined }])
      expect(accepts({ ...minimal, checks: [{ ...check, ...bad }] }), JSON.stringify(bad)).toBe(false);
    expect(accepts({ ...minimal, checks: [{ ...check, run: ["tool", ""] }] })).toBe(true);
  });

  it("REPO-3 a verify script is a file in the folder verify", () => {
    const script = (s: string) => accepts({ ...minimal, verify: [{ id: "v", run: ["node"], script: s, seconds: 1 }] });
    expect(script("a/b.mjs")).toBe(true);
    for (const bad of ["../x.mjs", "/x.mjs", "a/../../x", ""]) expect(script(bad), bad).toBe(false);
  });

  it("REPO-7 a module has a name, paths, and its own checks, and each ID is used one time", () => {
    const m = (over: object) => accepts({ ...minimal, modules: [{ name: "m", paths: ["src/**"], checks: [{ ...check, id: "m1" }], ...over }] });
    expect(m({})).toBe(true);
    expect(m({ paths: [] })).toBe(false);
    expect(m({ paths: ["../x"] })).toBe(false);
    expect(m({ checks: [check] })).toBe(false);
    expect(accepts({ ...minimal, setup: [{ id: "types", run: ["x"], seconds: 1 }] })).toBe(false);
    const two = { name: "m", paths: ["a"] };
    expect(accepts({ ...minimal, modules: [two, two] })).toBe(false);
  });

  it("REPO-12 the variables that the harness sets cannot be in the list", () => {
    expect(accepts({ ...minimal, env: ["CI", "MY_TOKEN"] })).toBe(true);
    for (const v of ["PATH", "HOME", "TMPDIR", "HARNESS_EVIDENCE_DIR", "Path", "A=B", ""]) expect(accepts({ ...minimal, env: [v] }), v).toBe(false);
  });
});

describe("checks.yaml, version 2", () => {
  const proof = { id: "unit", run: ["pnpm", "vitest", "run"], seconds: 120, report: "vitest-json" };
  it("RUN-14 a proof command has an ID that no other command uses, a time limit, and a known report format", () => {
    expect(accepts({ ...minimal, proofs: [proof] })).toBe(true);
    for (const bad of [{ id: "types" }, { run: [] }, { seconds: 0 }, { report: "junit" }, { exit: 0 }])
      expect(accepts({ ...minimal, proofs: [{ ...proof, ...bad }] }), JSON.stringify(bad)).toBe(false);
  });
  it("DAT-4 reads version 1, writes only version 2, and does not change the meaning of version 1", () => {
    const v1 = { ...minimal, schema_version: 1 };
    expect(checksFormat.read(v1)).toEqual(checksFormat.read(minimal));
    expect(accepts(v1)).toBe(false);
    expect(() => checksFormat.read({ ...v1, proofs: [proof] })).toThrow();
  });
  it("RUN-14 an ID with a prefix of the harness is refused, and is found in a file with version 1", () => {
    const own = ["proof-0", "setup-a", "verify-a", "decision-1"];
    for (const id of own) {
      const checks = [{ ...check, id }];
      expect(accepts({ ...minimal, checks }), id).toBe(false);
      expect(accepts({ ...minimal, modules: [{ name: "m", paths: ["a"], checks }] }), id).toBe(false);
      expect(reservedCheckIds(checksFormat.read({ ...minimal, schema_version: 1, checks }))).toEqual([id]);
    }
    expect(reservedCheckIds(checksFormat.read(minimal))).toEqual([]);
    expect(accepts({ ...minimal, checks: [{ ...check, id: "proofs" }] })).toBe(true);
  });
});

describe("the verification report", () => {
  const read = (v: unknown) => { try { verifyReportFormat.write(v); return true; } catch { return false; } };
  const failed = (status: string) => ({ ...makeVerifyReport().commands[0], status, exit: 1 });

  it("VER-17 only code 0 is a success, and each result has its code", () => {
    expect(VERIFY_EXIT).toEqual({ passed: 0, failed: 1, "decision-required": 2, "not-executed": 3, "candidate-checks-passed": 4, incorrect: 64 });
    expect(read(makeVerifyReport())).toBe(true);
    expect(read({ ...makeVerifyReport(), exit_code: 3 })).toBe(false);
    expect(read({ ...makeVerifyReport(), limits: [] })).toBe(false);
  });

  it("VER-18 each command that is not passed makes the result failed, and no report can state a different result", () => {
    for (const status of ["failed", "timed-out", "not-started", "not-run"]) {
      const commands = [...makeVerifyReport().commands, { ...failed(status), id: "second" }];
      expect(verifyResult({ ...makeVerifyReport(), commands } as never), status).toBe("failed");
      expect(read({ ...makeVerifyReport(), commands }), status).toBe(false);
      expect(read({ ...makeVerifyReport(), commands, result: "failed", exit_code: 1 }), status).toBe(true);
    }
    expect(verifyResult({ ...makeVerifyReport(), commands: [] })).toBe("failed");
    expect(read({ ...makeVerifyReport(), commands: [{ ...makeVerifyReport().commands[0], exit: 7 }] })).toBe(false);
  });

  it("VER-15 a condition with no decision has priority, and no code can have operated", () => {
    const conditions = [{ kind: "lock-file" as const, path: "pnpm-lock.yaml", detail: "changed" }];
    expect(verifyResult({ ...makeVerifyReport(), conditions })).toBe("decision-required");
    expect(read({ ...makeVerifyReport(), conditions, result: "decision-required", exit_code: 2 })).toBe(false);
    expect(read({ ...makeVerifyReport(), conditions, accepted: { decision_ref: "review 7", necessary: true } })).toBe(true);
  });

  it("VER-19 checks of the commit itself never give the result passed", () => {
    const own = {
      ...makeVerifyReport(), checks_source: "candidate" as const, accepted: { decision_ref: "review 7", necessary: true },
      conditions: [{ kind: "no-independent-checks" as const, path: ".harness/checks.yaml", detail: "absent" }],
    };
    expect(verifyResult(own)).toBe("candidate-checks-passed");
    expect(read(own)).toBe(false);
    expect(read({ ...own, result: "candidate-checks-passed", exit_code: 4 })).toBe(true);
    expect(read({ ...own, conditions: [], result: "candidate-checks-passed", exit_code: 4 })).toBe(false);
  });
});
