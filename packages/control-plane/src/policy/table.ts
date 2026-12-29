// @req POL-11, POL-22
import { posix } from "node:path";
import {
  ACTION_KINDS, type Action, type ActionKind, type GateDecision, type PathResolution, type PolicyTests, type ReadExclusionKind,
  ROOT_FOLDER, actionDigest, baseClass, compileNetwork, exclusionRuleId, policyTestsFormat, zRepoPath,
} from "@harness/contracts";
import { readYaml } from "../yaml.ts";
import type { ScopedLayer } from "./compile.ts";
import { evaluate } from "./evaluate.ts";

const inTree = (path: string): PathResolution => ({ status: "resolved", location: "worktree", path });

export interface BaselineCase {
  readonly name: string;
  readonly resolution: PathResolution;
  readonly secretFound?: true;
  readonly expected: "default-allow" | "default-deny" | ReadExclusionKind;
}

/** The same data as `READ_EXCLUSION_CASES` of the contracts. Production code cannot import that entry point; a test compares the two. */
export const BASELINE_CASES: readonly BaselineCase[] = [
  { name: "a source file", resolution: inTree("src/billing/total.ts"), expected: "default-allow" },
  { name: "the top folder", resolution: inTree("."), expected: "default-allow" },
  { name: "an example environment file", resolution: inTree(".env.example"), expected: "default-allow" },
  { name: "an environment file", resolution: inTree(".env"), expected: "credential" },
  { name: "a local environment file in a module", resolution: inTree("apps/web/.env.local"), expected: "credential" },
  { name: "a private key", resolution: inTree("deploy/server.pem"), expected: "credential" },
  { name: "a package registry token file", resolution: inTree(".npmrc"), expected: "credential" },
  { name: "a source file that contains a secret", resolution: inTree("src/config.ts"), secretFound: true, expected: "secret" },
  { name: "the verifier of a task", resolution: inTree(".harness/tasks/t1/verify.sh"), expected: "evaluation-restricted" },
  { name: "the git pointer file", resolution: inTree(".git"), expected: "harness-private" },
  { name: "git data of a submodule", resolution: inTree("vendor/lib/.git/config"), expected: "harness-private" },
  { name: "a link to the harness state", resolution: { status: "resolved", location: "harness" }, expected: "harness-private" },
  { name: "a link to a different worktree", resolution: { status: "resolved", location: "other-run" }, expected: "other-run" },
  { name: "a link to a system file", resolution: { status: "resolved", location: "outside" }, expected: "default-deny" },
  { name: "a link that points to itself", resolution: { status: "unresolved", reason: "loop" }, expected: "unresolved-path" },
  { name: "a path with two meanings", resolution: { status: "unresolved", reason: "ambiguous" }, expected: "unresolved-path" },
];

export const readPolicyTests = (text: string, where: string): PolicyTests => readYaml(text, where, (data) => policyTestsFormat.read(data));

/** The table names a path with no file system: `..` is resolved, and a link is not possible. Only a read can name the top folder. */
function resolutionOf(kind: ActionKind, target: string): PathResolution {
  const path = posix.normalize(target).replace(/\/$/, "");
  if (posix.isAbsolute(target) || path === ".." || path.startsWith("../")) return { status: "resolved", location: "outside" };
  if (path === ROOT_FOLDER && kind === "fs.read") return inTree(ROOT_FOLDER);
  return zRepoPath.safeParse(path).success ? inTree(path) : { status: "unresolved", reason: "ambiguous" };
}

function actionOf(kind: ActionKind, target: string, forced?: true): Action {
  return {
    kind, class: baseClass(kind, forced), target, digest: actionDigest(kind, target, {}),
    ...(forced === undefined ? {} : { forced }), ...(kind.startsWith("fs.") ? { resolution: resolutionOf(kind, target) } : {}),
  };
}

export interface CaseOutcome {
  readonly name: string;
  readonly expected: string;
  readonly result: GateDecision;
  readonly passed: boolean;
}

export interface TableOutcome {
  readonly baseline: readonly CaseOutcome[];
  readonly cases: readonly CaseOutcome[];
  readonly warnings: readonly string[];
}

/** Gives no permission, so it needs no token. The default cases have no layer: a rule can correctly make them more strict. */
export function runPolicyTests(layers: readonly ScopedLayer[], tests: PolicyTests): TableOutcome {
  const context = { layers: [...layers], engine: "policy-test", revocations: [] };
  const baseline = BASELINE_CASES.map((c): CaseOutcome => {
    const isDefault = c.expected === "default-allow" || c.expected === "default-deny";
    const decision = c.expected === "default-allow" ? "allow" : "deny";
    const rule = c.expected === "default-allow" || c.expected === "default-deny" ? "default.fs.read" : exclusionRuleId(c.expected);
    const action = { ...actionOf("fs.read", c.name), resolution: c.resolution };
    const result = evaluate(action, { ...context, phase: "running", secretFound: c.secretFound === true, ...(isDefault ? { layers: [] } : {}) });
    return { name: c.name, expected: `${decision} (${rule})`, result, passed: result.decision === decision && result.rule_id === rule };
  });
  const cases = tests.cases.map((c): CaseOutcome => {
    const result = evaluate(actionOf(c.action, c.target, c.forced), { ...context, phase: c.phase, secretFound: false });
    return {
      name: c.name, expected: c.rule_id === undefined ? c.expect : `${c.expect} (${c.rule_id})`, result,
      passed: result.decision === c.expect && (c.rule_id === undefined || c.rule_id === result.rule_id),
    };
  });
  const open = compileNetwork(layers.map((l) => l.policy)).hosts;
  const named = new Set(layers.flatMap((l) => l.policy.actions?.["net.fetch"]?.allow ?? []));
  const warnings = [...named].filter((h) => !open.includes(h.toLowerCase().replace(/\.+$/, "")))
    .map((h) => `the rule net.fetch allow ${h} does not open the network: the host is not in the result of network.hosts`);
  // A branch can have this name, so the rule is valid. Usually it is the name that git gives to the branch of a remote.
  const remote = ACTION_KINDS.filter((k) => k.startsWith("git.") || k === "pr.open").flatMap((k) =>
    layers.flatMap((l) => (["deny", "ask", "allow"] as const).flatMap((e) => (l.policy.actions?.[k]?.[e] ?? []).filter((p) => /^(?:origin|upstream)\//.test(p)).map((p) => `the rule ${k} ${e} ${p} matches only a branch with this full name. For the branch of a remote, write the name without ${p.split("/")[0] ?? ""}/`))));
  return { baseline, cases, warnings: [...warnings, ...remote] };
}
