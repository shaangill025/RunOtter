import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { type ActionKind, type Revocation, matchesRule } from "@harness/contracts";
import { makeAction } from "@harness/contracts/testing";
import { ConfigurationError, evaluate, examineRevocation, readLayer, readPolicyTests, runPolicyTests } from "../src/index.ts";
import { canMatch, isPlainTarget } from "../src/policy/patterns.ts";
import { layer } from "./samples.ts";

const PATHS = ["fs.read", "fs.write", "fs.delete"] as const, BRANCHES = ["git.commit", "git.push", "pr.open"] as const;
const BAD_PATHS = ["secret/", "./secret/**", "/secret/**", "a//b", "a/./b", "a/../b", "../a", "a\\b", "", "**/", " secret/**", "secret/**\n", "secret /**", "\u00a0secret"];
const BAD_BRANCHES = [
  "refs/heads/main", "refs/**", "Refs/heads/main", "heads/main", "remotes/origin/main", "tags/v1", "/main", "./main", "main/", "release/", "a//b", "a/./b", "a/../b",
  "main ", " main", "a\\b", "HEAD", "head", "@", "+main", ":main", "HEAD:main", "main^", "*.lock", "a.lock/b", "a/.b", "main.", "[ab]", "ma\u200bin", "",
];
const GOOD_PATHS = ["**", "*", "secret/**", "secret", "**/*.env", ".harness/**", ".github/workflows/**", "db/migrations/**", "a b", "é", "README.md", "a/**/b", "?", "{a,b}", "refs/heads/main"];
const GOOD_BRANCHES = ["**", "*", "main", "agent/*", "release/*", "**/x", "Main", "é", "?", "v1.*", "origin/main", "feature/refs/x"];

const text = (kind: string, effect: string, pattern: string) => JSON.stringify({ schema_version: 2, actions: { [kind]: { [effect]: [pattern] } } });
const revocation = (action: ActionKind, pattern: string): Revocation => ({ revocation_id: "r1", effect: { type: "deny", action, patterns: [pattern] } }) as unknown as Revocation;
const context = (layers: ReturnType<typeof layer>[], revocations: Revocation[] = []) => ({ layers, phase: "running" as const, engine: "own-loop", secretFound: false, revocations });

describe("patterns of rules", () => {
  const forms: [readonly ActionKind[], string[], string[]][] = [[PATHS, BAD_PATHS, GOOD_PATHS], [BRANCHES, BAD_BRANCHES, GOOD_BRANCHES]];
  it.each(forms.flatMap(([kinds, bad]) => kinds.map((k) => [k, bad] as const)))("POL-19 a rule for %s that can never match is refused, in a policy and in a revocation", (kind, bad) => {
    for (const p of bad) {
      for (const effect of ["deny", "ask", ...(kind === "fs.delete" ? [] : ["allow"])])
        expect(() => readLayer(text(kind, effect, p), "repository", "the policy"), `${effect} ${JSON.stringify(p)}`).toThrow(ConfigurationError);
      expect(() => { examineRevocation(revocation(kind, p)); }, JSON.stringify(p)).toThrow("can never match");
    }
  });

  it("POL-19 the message names the pattern, the action, and the correct form", () => {
    expect(() => readLayer(text("git.push", "deny", "refs/heads/main"), "repository", "policy.yaml")).toThrow(/^policy\.yaml .*deny.*"refs\/heads\/main" for git\.push can never match.*short name of a branch/s);
  });

  it.each(forms.flatMap(([kinds, , good]) => kinds.map((k) => [k, good] as const)))("POL-19 a correct rule for %s is accepted", (kind, good) => {
    for (const p of good) {
      expect(() => readLayer(text(kind, "deny", p), "repository", "the policy"), p).not.toThrow();
      expect(() => { examineRevocation(revocation(kind, p)); }, p).not.toThrow();
    }
  });

  it("POL-19 the other kinds: a host, a command, and a tool", () => {
    for (const [kind, p] of [["net.fetch", "*.example.com"], ["net.fetch", "Example.com."], ["shell.exec", "rm *"], ["shell.exec", "ls ?"], ["mcp.call", "*"]] as const) expect(() => readLayer(text(kind, "deny", p), "repository", "f"), p).not.toThrow();
    for (const [kind, p] of [["net.fetch", "https://example.com"], ["shell.exec", ""], ["mcp.call", ""], ["shell.exec", "rm *\n"], ["mcp.call", " deploy"]] as const) expect(() => readLayer(text(kind, "deny", p), "repository", "f"), p).toThrow(ConfigurationError);
  });

  it("POL-19 each accepted pattern matches a target that the evaluator accepts, and a refused one matches none", async () => {
    const part = fc.constantFrom("a", "B", "*", "**", "?", ".", "..", "/", "\\", " ", "refs", "heads", "main", "@", "{", ":", ".lock", "-", "é");
    const word = fc.array(part, { maxLength: 6 }).map((x) => x.join(""));
    await fc.assert(fc.property(fc.constantFrom(...PATHS, ...BRANCHES), word, word, (kind, pattern, target) => {
      const some = pattern.replaceAll(/[*?]/g, "x");
      if (canMatch(kind, pattern)) return isPlainTarget(kind, some) && matchesRule(kind, pattern, some, "deny");
      // A name can have a space at its end, but a rule cannot: it is nearly always a mistake.
      return target.split("/").some((p) => p !== p.trim()) || !(isPlainTarget(kind, target) && matchesRule(kind, pattern, target, "deny"));
    }), { numRuns: 3000 });
  });

  it("POL-17 POL-19 a pattern that can never match, in an old snapshot or an old event, refuses each target", () => {
    const allow = (over: object) => layer("repository", { actions: { "git.push": { allow: ["**"], ...over } } });
    const push = makeAction("git.push", "main");
    expect(evaluate(push, context([allow({})])).decision).toBe("allow");
    expect(evaluate(push, context([allow({ deny: ["refs/heads/main"] })])).decision).toBe("deny");
    expect(evaluate(push, context([allow({ ask: ["refs/heads/main"] })])).decision).toBe("ask");
    expect(evaluate(push, context([allow({})], [revocation("git.push", "refs/heads/main")]))).toEqual({ decision: "deny", rule_id: "revocation.r1" });
    expect(evaluate(push, context([allow({})], [revocation("git.push", "release/*")])).decision).toBe("allow");
    // An allow with no effect stays without effect.
    expect(evaluate(push, context([layer("repository", { actions: { "git.push": { allow: ["refs/heads/main"] } } })])).decision).toBe("deny");
  });

  it("POL-19 POL-22 the rules for reads apply to the top folder also", () => {
    const top = makeAction("fs.read", ".", { resolution: { status: "resolved", location: "worktree", path: "." } });
    const read = (actions: object) => evaluate(top, context([layer("repository", { actions })])).decision;
    expect([read({}), read({ "fs.read": { deny: ["**"] } }), read({ "fs.read": { ask: ["*"] } }), read({ "fs.read": { deny: ["src/**"] } })]).toEqual(["allow", "deny", "ask", "allow"]);
  });

  it("POL-19 a branch with a second meaning is refused for each git action, also with allow for all", () => {
    for (const kind of BRANCHES)
      for (const target of ["refs/heads/main", "HEAD", "+main", "HEAD:main"])
        expect(evaluate(makeAction(kind, target), context([layer("repository", { actions: { [kind]: { allow: ["**"] } } })])).decision, `${kind} ${target}`).toBe("deny");
  });

  it("POL-11 a rule for origin/main is valid, and the table gives a warning", () => {
    const tests = readPolicyTests("schema_version: 1\ncases: []", "f");
    const warnings = (p: string) => runPolicyTests([layer("repository", { actions: { "pr.open": { deny: [p] } } })], tests).warnings;
    expect(warnings("origin/main")).toEqual([expect.stringContaining("write the name without origin/")]);
    expect(warnings("main")).toEqual([]);
  });
});
