import { describe, expect, it } from "vitest";
import { READ_EXCLUSION_CASES, RunLog, POLICY, makeAction, makeInit, makePolicy } from "@harness/contracts/testing";
import type { Action, DecisionValue } from "@harness/contracts";
import { readPolicyTests, replayPolicy, runPolicyTests } from "../src/index.ts";
import { BASELINE_CASES } from "../src/policy/table.ts";
import { layer } from "./samples.ts";

const REPOSITORY = layer("repository", { actions: { "fs.write": { allow: ["**"], deny: ["db/**"] }, "git.push": { allow: ["agent/*"] }, "net.fetch": { allow: ["a.example.com", "B.example.com"] } }, network: { hosts: ["b.example.com"] } });
const table = (...cases: object[]) => readPolicyTests(JSON.stringify({ schema_version: 1, cases }), "the table");
const run = (...cases: object[]) => runPolicyTests([REPOSITORY], table(...cases));

describe("policy tests", () => {
  it("POL-22 the baseline cases are the cases of the contracts, and they pass with each layer", () => {
    expect(BASELINE_CASES).toEqual(READ_EXCLUSION_CASES);
    const strict = layer("repository", { actions: { "fs.read": { deny: ["**"], class: "destructive" } } });
    for (const l of [[], [REPOSITORY], [strict]]) expect(runPolicyTests(l, table()).baseline.filter((c) => !c.passed)).toEqual([]);
  });

  it("POL-11 a case passes only if its decision and its rule ID agree", () => {
    const write = { name: "w", action: "fs.write", target: "db/1.sql" };
    const passed = (c: object) => run(c).cases.map((r) => r.passed);
    expect(passed({ ...write, expect: "deny" })).toEqual([true]);
    expect(passed({ ...write, expect: "allow" })).toEqual([false]);
    expect(passed({ ...write, expect: "deny", rule_id: "repository.fs.write.deny.db/**" })).toEqual([true]);
    expect(passed({ ...write, expect: "deny", rule_id: "default.fs.write" })).toEqual([false]);
    expect(passed({ ...write, target: "a", phase: "planning", expect: "deny", rule_id: "phase.planning.fs.write" })).toEqual([true]);
    expect(passed({ name: "f", action: "git.push", target: "agent/1", forced: true, expect: "deny" })).toEqual([true]);
  });

  it.each([
    ["src/../db/1", "repository.fs.write.deny.db/**"], ["./db//1", "repository.fs.write.deny.db/**"], ["db/", "repository.fs.write.deny.db/**"], ["../x", "baseline.fs.write.outside-worktree"], ["a/../..", "baseline.fs.write.outside-worktree"],
    ["/etc/passwd", "baseline.fs.write.outside-worktree"], ["a\\b", "baseline.fs.write.unresolved-path"], [".", "baseline.fs.write.unresolved-path"], [".github/workflows/x.yml", "baseline.fs.write.protected-path"],
  ])("POL-11 the path %j of a case is resolved before the decision", (target, rule_id) => {
    expect(run({ name: "p", action: "fs.write", target, expect: "deny" }).cases[0]?.result).toEqual({ decision: "deny", rule_id });
  });

  it("POL-11 POL-22 a case can read the top folder, as the gate permits it, and cannot change it", () => {
    const result = (action: string, target: string) => run({ name: "p", action, target, expect: "deny" }).cases[0]?.result;
    for (const target of [".", "./", "src/.."]) {
      expect(result("fs.read", target), target).toEqual({ decision: "allow", rule_id: "default.fs.read" });
      for (const action of ["fs.write", "fs.delete"]) expect(result(action, target), `${action} ${target}`).toEqual({ decision: "deny", rule_id: `baseline.${action}.unresolved-path` });
    }
  });

  it("POL-11 a rule for net.fetch gives a warning if the network list does not contain its host", () => {
    expect(run().warnings).toEqual([expect.stringContaining("a.example.com")]);
  });

  it("POL-11 a table with an unknown field, a repeated name, or a newer version is refused", () => {
    const c = { name: "x", action: "fs.read", target: "a", expect: "allow" };
    for (const t of [{ schema_version: 2, cases: [] }, { schema_version: 1, cases: [c, c] }, { schema_version: 1, cases: [{ ...c, expected: "allow" }] }, { schema_version: 1 }])
      expect(() => readPolicyTests(JSON.stringify(t), "the table")).toThrow("the table is not correct");
  });
});

describe("policy replay", () => {
  function log(decisions: [Action, DecisionValue | undefined, string][], phase: "planning" | "running" = "running") {
    const l = new RunLog();
    const policy = makePolicy({ layers: [...POLICY.layers, REPOSITORY] });
    l.add("run.state", { to: "created", init: makeInit() });
    l.add("run.state", { from: "created", to: "preparing", cause: "started" });
    l.add("policy.recorded", { policy });
    l.add("run.state", { from: "preparing", to: phase, cause: "prepared" });
    for (const [action, decision, rule_id] of decisions) {
      l.add("action.requested", { action });
      if (decision !== undefined) l.add("action.decision", { action, decision, rule_id, policy_hash: policy.hash });
    }
    return l.events;
  }

  it("POL-12 only a different decision is a difference, and the other layers stay", () => {
    const events = log([
      [makeAction("fs.write", "src/a"), "allow", "repository.fs.write.allow.**"], [makeAction("fs.write", "db/1"), "deny", "repository.fs.write.deny.db/**"],
      [makeAction("fs.read", ".env"), "deny", "baseline.fs.read.credential"], [makeAction("fs.read", "src/config.ts"), "deny", "baseline.fs.read.secret"],
      [makeAction("fs.write", "src/x"), "deny", "revocation.r1"], [makeAction("fs.write", "src/y"), "deny", "gate.unavailable"], [makeAction("fs.write", "src/z"), undefined, ""],
    ]);
    const r = replayPolicy(events, layer("repository", { actions: { "fs.write": { allow: ["db/**"], ask: ["src/**"] }, "fs.read": { allow: ["**"] } } }));
    expect(r).toMatchObject({ repository: "my-co/billing", compared: 2, kept: 3, unknown: 2 });
    expect(r.differences.map((d) => [d.target, d.recorded.decision, d.proposed.decision])).toEqual([["src/a", "allow", "ask"], ["db/1", "deny", "allow"]]);
    expect(replayPolicy(events, REPOSITORY).differences).toEqual([]);
  });

  it("POL-12 the phase of the log stays in force", () => {
    const events = log([[makeAction("fs.write", "a"), "deny", "phase.planning.fs.write"]], "planning");
    expect(replayPolicy(events, layer("repository", { actions: { "fs.write": { allow: ["**"] } } })).differences).toEqual([]);
  });

  it("POL-12 a decision with no snapshot, and an event of a newer version, are errors", () => {
    const events = log([[makeAction("fs.write", "a"), "allow", "x"]]);
    expect(() => replayPolicy(events.filter((e) => e.envelope.type !== "policy.recorded"), REPOSITORY)).toThrow("no policy snapshot");
    expect(() => replayPolicy(events.map((e) => ({ ...e, envelope: { ...e.envelope, schema_version: 2 } })), REPOSITORY)).toThrow("schema_version 2");
  });
});
