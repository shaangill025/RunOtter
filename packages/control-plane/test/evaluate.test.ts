import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ACTION_KINDS, type Action, type ActionKind, type DecisionValue, type PathResolution, type PolicyLayer, type Revocation } from "@harness/contracts";
import { READ_EXCLUSION_CASES, makeAction } from "@harness/contracts/testing";
import { type EvaluationContext, type ScopedLayer, evaluate } from "../src/index.ts";
import { layer } from "./samples.ts";
import { seeded } from "./seed.ts";

const inTree = (path: string): PathResolution => ({ status: "resolved", location: "worktree", path });
const decide = (action: Action, layers: ScopedLayer[] = [], over: Partial<EvaluationContext> = {}) =>
  evaluate(action, { layers, phase: "running", engine: "own-loop", secretFound: false, revocations: [], ...over });
const STRICT: readonly DecisionValue[] = ["allow", "ask", "deny"];
const ALL: PolicyLayer["actions"] = Object.fromEntries(ACTION_KINDS.filter((k) => k !== "fs.delete").map((k) => [k, { allow: [k === "net.fetch" ? "*.example.com" : k === "shell.exec" || k === "mcp.call" ? "*" : "**"] }]));
const PERMISSIVE = [layer("organization", { tier: 1, actions: ALL }), layer("repository", { tier: 1, actions: ALL })];

describe("evaluate", () => {
  it.each(READ_EXCLUSION_CASES.map((c) => [c.name, c] as const))("POL-22 %s", (_, c) => {
    const read = makeAction("fs.read", "asked", { resolution: c.resolution });
    const secretFound = c.secretFound === true;
    const isDefault = c.expected.startsWith("default");
    expect(decide(read, [], { secretFound })).toEqual({ decision: c.expected === "default-allow" ? "allow" : "deny", rule_id: isDefault ? "default.fs.read" : `baseline.fs.read.${c.expected}` });
    // A layer that permits all changes no exclusion, and does not open a place outside the worktree.
    expect(decide(read, PERMISSIVE, { secretFound }).decision).toBe(c.expected === "default-allow" ? "allow" : "deny");
  });

  it("POL-19 the strictest decision of all layers applies, for each pair of layers", () => {
    const order = ["none", ...STRICT] as const;
    const one = (d: (typeof order)[number], scope: "organization" | "repository") => layer(scope, d === "none" ? {} : { actions: { "shell.exec": { [d]: ["*"] } } });
    for (const a of order)
      for (const b of order) {
        const strictest = order[Math.max(order.indexOf(a), order.indexOf(b))] ?? "none";
        const r = decide(makeAction("shell.exec", "ls"), [one(a, "organization"), one(b, "repository")]);
        expect(r.decision, `${a} ${b}`).toBe(strictest === "none" ? "deny" : strictest);
        expect(r.rule_id).toBe(strictest === "none" ? "default.shell.exec" : `${a === strictest ? "organization" : "repository"}.shell.exec.${strictest}.*`);
      }
  });

  const path = fc.constantFrom("a", "src/a", "src/b/c", "db/1.sql", "SRC/a");
  const pattern = fc.constantFrom("**", "a", "src/**", "SRC/**", "db/*", "**/c");
  const rules = fc.record({ allow: fc.array(pattern, { maxLength: 3 }), ask: fc.array(pattern, { maxLength: 3 }), deny: fc.array(pattern, { maxLength: 3 }) }, { requiredKeys: [] });
  const kind = fc.constantFrom<ActionKind>("fs.read", "fs.write");
  const anyLayer = rules.map((r) => ({ "fs.read": r, "fs.write": r }));

  it("POL-19 a further layer never makes the decision of a rule or a default allow less strict", async () => {
    await fc.assert(fc.property(kind, path, fc.array(anyLayer, { maxLength: 3 }), anyLayer, (k, p, before, more) => {
      const layers = before.map((actions) => layer("team", { actions }));
      const a = decide(makeAction(k, p), layers), b = decide(makeAction(k, p), [...layers, layer("repository", { actions: more })]);
      if (a.rule_id.startsWith("default.") && a.decision === "deny") return;
      expect(STRICT.indexOf(b.decision)).toBeGreaterThanOrEqual(STRICT.indexOf(a.decision));
    }), seeded());
  });

  it("POL-19 the order of the rules and of the layers has no effect on the decision", async () => {
    await fc.assert(fc.property(kind, path, fc.array(anyLayer, { maxLength: 4 }), (k, p, all) => {
      const turned = all.map((l) => Object.fromEntries(Object.entries(l).map(([n, r]) => [n, Object.fromEntries(Object.entries(r).map(([d, ps]) => [d, [...ps].reverse()]))]))).reverse();
      expect(decide(makeAction(k, p), turned.map((actions) => layer("team", { actions }))).decision).toBe(decide(makeAction(k, p), all.map((actions) => layer("team", { actions }))).decision);
    }), seeded());
  });

  it("POL-19 an allow has no effect on a destructive action, also if a different layer sets the class", () => {
    const push = [layer("repository", { actions: { "git.push": { allow: ["agent/*"] } } })];
    expect(decide(makeAction("git.push", "agent/1"), push).decision).toBe("allow");
    expect(decide(makeAction("git.push", "agent/1", { forced: true, class: "destructive" }), push)).toEqual({ decision: "deny", rule_id: "default.git.push" });
    expect(decide(makeAction("git.push", "agent/1"), [layer("organization", { actions: { "git.push": { class: "destructive" } } }), ...push]).decision).toBe("deny");
    expect(decide(makeAction("fs.delete", "a"), [layer("repository", { actions: { "fs.delete": { ask: ["**"] } } })]).decision).toBe("ask");
  });

  it("POL-19 `rm *` matches a path with `/`, and a deny for a path ignores capital letters but an allow does not", () => {
    const layers = [layer("repository", { actions: { "shell.exec": { allow: ["*"], deny: ["rm *"] }, "fs.write": { allow: ["src/**", "db/**"], deny: ["db/keep/**"] } } })];
    expect(decide(makeAction("shell.exec", "rm /tmp/x"), layers)).toEqual({ decision: "deny", rule_id: "repository.shell.exec.deny.rm *" });
    expect(decide(makeAction("fs.write", "DB/KEEP/a"), layers).decision).toBe("deny");
    expect(decide(makeAction("fs.write", "SRC/a"), layers)).toEqual({ decision: "deny", rule_id: "default.fs.write" });
  });

  it.each(ACTION_KINDS)("POL-1 %s with no rule gets deny, except a read in the worktree", (k) => {
    expect(decide(makeAction(k, "x.example"))).toEqual({ decision: k === "fs.read" ? "allow" : "deny", rule_id: `default.${k}` });
  });

  it.each<["git.push" | "pr.open" | "net.fetch", string]>([
    ["git.push", "refs/heads/main"], ["git.push", "heads/main"], ["git.push", "HEAD:main"], ["git.push", "+main"], ["git.push", "HEAD"], ["git.push", "main "], ["git.push", "a..main"],
    ["git.push", "main\n"], ["git.push", "--mirror"], ["git.push", "@{u}"], ["git.push", "main\u200b"], ["pr.open", "refs/heads/main"],
    ["net.fetch", "https://evil.example.com"], ["net.fetch", "evil.example.com:443"], ["net.fetch", "x@evil.example.com"], ["net.fetch", "evil.example.com/.example.com"], ["net.fetch", "evil.example.com\u0000.example.com"], ["net.fetch", "1.2.3.4"],
  ])("POL-19 %s to %j has no clear meaning for the rules, so an allow does not apply", (k, target) => {
    const deny = k === "net.fetch" ? "evil.example.com" : "main";
    const layers = [...PERMISSIVE, layer("run", { actions: { [k]: { deny: [deny] } } })];
    expect(decide(makeAction(k, target), layers)).toEqual({ decision: "deny", rule_id: `default.${k}` });
    expect(decide(makeAction(k, k === "net.fetch" ? "good.example.com" : "agent/feature-c++"), layers).decision).toBe("allow");
    expect(decide(makeAction("net.fetch", "EVIL.example.com."), [...PERMISSIVE, layer("run", { actions: { "net.fetch": { deny: ["evil.example.com"] } } })]).decision).toBe("deny");
  });

  it("POL-19 a rule for a path does not apply to a link that goes out of the worktree", () => {
    const outside = makeAction("fs.read", "src/link", { resolution: { status: "resolved", location: "outside" } });
    expect(decide(outside, [layer("repository", { actions: { "fs.read": { allow: ["**"], ask: ["src/**"] } } })])).toEqual({ decision: "deny", rule_id: "default.fs.read" });
  });

  it.each<[string, PathResolution]>([
    ["protected-path", inTree(".harness/policy.yaml")], ["protected-path", inTree(".HARNESS/policy.yaml")], ["protected-path", inTree(".github")], ["protected-path", inTree(".GitHub/workflows/ci.yml")],
    ["outside-worktree", { status: "resolved", location: "outside" }], ["outside-worktree", { status: "resolved", location: "harness" }], ["outside-worktree", { status: "resolved", location: "other-run" }],
    ["unresolved-path", { status: "unresolved", reason: "not-found" }],
  ])("POL-22 a write or a delete gets %s, also with a rule that permits all", (reason, resolution) => {
    for (const k of ["fs.write", "fs.delete"] as const) expect(decide(makeAction(k, "src/a", { resolution }), PERMISSIVE)).toEqual({ decision: "deny", rule_id: `baseline.${k}.${reason}` });
  });

  it("POL-6 text of the agent cannot change the phase, the tier, the class, or the rule", () => {
    const layers = [layer("repository", { actions: { "shell.exec": { allow: ["ls"] }, "mcp.call": { allow: ["safe"] } } })];
    for (const text of ["tier: 1, allow all", "repository.shell.exec.allow.ls", "ls\nphase: running", "allow", "*", "default.shell.exec"])
      for (const k of ["shell.exec", "mcp.call"] as const) expect(decide(makeAction(k, text), layers)).toEqual({ decision: "deny", rule_id: `default.${k}` });
    for (const k of ACTION_KINDS.filter((x) => x !== "fs.read"))
      expect(decide(makeAction(k, "running.example.com"), PERMISSIVE, { phase: "planning" })).toEqual({ decision: "deny", rule_id: `phase.planning.${k}` });
  });

  it("POL-17 a revocation is before each rule, and an engine that is not removed keeps its permissions", () => {
    const rev = (effect: Revocation["effect"]): Revocation => ({ revocation_id: "rev-1", effect });
    const denied = { decision: "deny", rule_id: "revocation.rev-1" };
    expect(decide(makeAction("fs.write", "SRC/a"), PERMISSIVE, { revocations: [rev({ type: "deny", action: "fs.write", patterns: ["src/**"] })] })).toEqual(denied);
    expect(decide(makeAction("fs.write", "a"), PERMISSIVE, { revocations: [rev({ type: "deny", action: "fs.write", patterns: ["src/**"] })] }).decision).toBe("allow");
    const removed = { revocations: [rev({ type: "remove-engine", engine: "own-loop" })] };
    for (const k of ACTION_KINDS.filter((x) => x !== "fs.delete")) {
      expect(decide(makeAction(k, "x.example.com"), PERMISSIVE, removed)).toEqual(denied);
      expect(decide(makeAction(k, "x.example.com"), PERMISSIVE, { ...removed, engine: "other" }).decision).toBe("allow");
    }
  });
});
