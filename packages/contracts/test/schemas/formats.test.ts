import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  ACTION_KINDS, BASELINE_READ_EXCLUSIONS, DECISION_ORDER, type PolicyLayer, READ_EXCLUSION_KINDS, actionDigest,
  baseClass, brokenLink, configHash, defaultDecision, effectiveTier, eventFormat, exclusionRuleId, isAtLeast, isStale,
  manifestFormat, manifestHash, planFormat, policyFormat, proposedProof, redGreenProves, taskFormat, zAction,
  zConfigIdentity, zEvidenceItem, zPathResolution, zPendingDecision, zRepoPath,
} from "../../src/index.ts";
import {
  ACTION, IDENTITY, MANIFEST, READ_ACTION, READ_EXCLUSION_CASES, TASK, at, commit, hash, makeDecision, makeEvidence,
  makePlan, makeQuestion, makeVerification,
} from "../../testing/index.ts";

/** The examples of SPEC.md, with real values in the place of `<...>` and `...`. */
const spec = readFileSync(join(import.meta.dirname, "../../../../SPEC.md"), "utf8");
function example(marker: string): string {
  const block = [...spec.matchAll(/^```(?:yaml|json)\n([\s\S]*?)^```/gm)].map((m) => m[1] ?? "").find((b) => b.includes(marker));
  if (block === undefined) throw new Error(`SPEC.md has no example with "${marker}"`);
  return block
    .replaceAll(/sha256:(?:<[^>]+>|\.\.\.)/g, hash("example"))
    .replaceAll(/<(?:base|candidate)-sha>/g, commit("example"))
    .replaceAll(/<tokenizer-and-version>/g, "tokenizer-1")
    .replaceAll(/evt_(\w+)\.\.\./g, "evt_$1");
}

describe("the examples of SPEC.md are valid", () => {
  it.each([
    ["policy", "# .harness/policy.yaml", policyFormat],
    ["task", "# Example of a task", taskFormat],
    ["plan", "# Example of a plan", planFormat],
    ["manifest", "# Example of a manifest", manifestFormat],
  ])("DAT-2 %s", (_n, marker, format) => {
    const data: unknown = parse(example(marker));
    expect(format.write(data)).toEqual(data);
  });
  it("EVT-2 event", () => {
    const e = eventFormat.write(JSON.parse(example('"envelope"')));
    expect(e.envelope).toMatchObject({ type: "action.decision", scope: "run", seq: 17 });
  });
});

describe("policy", () => {
  const layer = (over: object): unknown => ({ schema_version: 2, ...over });
  const ok = (over: object) => {
    try {
      policyFormat.write(layer(over));
      return true;
    } catch {
      return false;
    }
  };
  it("DAT-3 refuses an unknown field at each depth, so a typing error is not silent", () => {
    expect(ok({ actons: {} })).toBe(false);
    expect(ok({ actions: { "fs.writ": {} } })).toBe(false);
    expect(ok({ actions: { "fs.write": { denny: ["**"] } } })).toBe(false);
    expect(ok({ budgets: { step: 1 } })).toBe(false);
  });
  it("POL-13 no rule can allow a destructive action", () => {
    expect(ok({ actions: { "fs.delete": { allow: ["tmp/**"] } } })).toBe(false);
    expect(ok({ actions: { "fs.delete": { ask: ["**"] } } })).toBe(true);
    expect(ok({ actions: { "mcp.call": { class: "destructive", allow: ["x"] } } })).toBe(false);
  });
  it("POL-20 a policy can only make a class more strict", () => {
    expect(ok({ actions: { "fs.write": { class: "read" } } })).toBe(false);
    expect(ok({ actions: { "fs.read": { class: "write" } } })).toBe(true);
    expect(ACTION_KINDS.filter((k) => baseClass(k) === "read")).toEqual(["fs.read"]);
    expect(ACTION_KINDS.filter((k) => baseClass(k) === "destructive")).toEqual(["fs.delete"]);
    expect(baseClass("git.push", true)).toBe("destructive");
    expect(isAtLeast("write", "destructive")).toBe(false);
  });
  it("POL-7 limits are whole numbers, and amounts are exact USD", () => {
    expect(ok({ budgets: { steps: 0 } })).toBe(false);
    expect(ok({ budgets: { minutes: 1.5 } })).toBe(false);
    expect(ok({ budgets: { usd: 0.0000001 } })).toBe(false);
    expect(ok({ budgets: { usd: "2.50", repair_cycles: 0 } })).toBe(true);
  });
  it("POL-8 POL-14 has the assurance minimum, the engines, the models, and the PR limit", () => {
    expect(ok({ assurance: { minimum: "A4" } })).toBe(false);
    expect(ok({ assurance: { minimum: "A1" }, engines: ["codex"], models: ["default"], limits: { open_agent_prs: 5 } })).toBe(true);
    expect(ok({ limits: { open_agent_prs: -1 } })).toBe(false);
  });
  it("POL-21 the tier is 0 or 1, the lowest applies, and the default is 0", () => {
    expect(ok({ tier: 2 })).toBe(false);
    const l = (tier?: 0 | 1): PolicyLayer => ({ schema_version: 2, ...(tier === undefined ? {} : { tier }) });
    expect(effectiveTier([])).toBe(0);
    expect(effectiveTier([l()])).toBe(0);
    expect(effectiveTier([l(1), l()])).toBe(1);
    expect(effectiveTier([l(1), l(0)])).toBe(0);
  });
  it("POL-3 POL-19 deny is the most strict decision, and only a read in the worktree has the default allow", () => {
    expect(DECISION_ORDER.at(-1)).toBe("deny");
    const allowed = ACTION_KINDS.flatMap((k) => [true, false].filter((w) => defaultDecision(k, w).decision === "allow").map((w) => [k, w]));
    expect(allowed).toEqual([["fs.read", true]]);
    expect(defaultDecision("net.fetch", true)).toEqual({ decision: "deny", rule_id: "default.net.fetch" });
  });
});

describe("POL-22 baseline read exclusions", () => {
  it("contains each kind, and each kind has a rule ID", () => {
    expect(new Set(BASELINE_READ_EXCLUSIONS.exclusions.map((e) => e.kind))).toEqual(new Set(READ_EXCLUSION_KINDS));
    expect(exclusionRuleId("credential")).toBe("baseline.fs.read.credential");
  });
  it("has at least one expected result for each kind and for the defaults", () => {
    expect(new Set(READ_EXCLUSION_CASES.map((c) => c.expected))).toEqual(new Set([...READ_EXCLUSION_KINDS, "default-allow", "default-deny"]));
    for (const c of READ_EXCLUSION_CASES) expect(zPathResolution.safeParse(c.resolution).success, c.name).toBe(true);
  });
  it("has a location or status exclusion for each resolution that is not in the worktree, or the default deny", () => {
    for (const c of READ_EXCLUSION_CASES.filter((x) => x.resolution.status === "unresolved")) expect(c.expected).toBe("unresolved-path");
    for (const c of READ_EXCLUSION_CASES)
      if (c.resolution.status === "resolved" && c.resolution.location !== "worktree") expect(c.expected).not.toBe("default-allow");
  });
  it("a file action must have a resolution, and a path that is not resolved cannot name a path in the worktree", () => {
    const { resolution, ...noResolution } = READ_ACTION;
    expect(resolution).toBeDefined();
    expect(zAction.safeParse(noResolution).success).toBe(false);
    expect(zAction.safeParse({ ...ACTION, resolution }).success).toBe(false);
    expect(zPathResolution.safeParse({ status: "unresolved", reason: "loop", path: "src/a.ts" }).success).toBe(false);
    expect(zPathResolution.safeParse({ status: "resolved", location: "outside", path: "src/a.ts" }).success).toBe(false);
  });
  it("RUN-5 only a read can name the top folder", () => {
    const top = { status: "resolved", location: "worktree", path: "." } as const;
    expect(zAction.safeParse({ ...READ_ACTION, resolution: top }).success).toBe(true);
    for (const kind of ["fs.write", "fs.delete"] as const) {
      const action = { ...READ_ACTION, kind, class: "destructive" as const };
      expect(zAction.safeParse(action).success, kind).toBe(true);
      expect(zAction.safeParse({ ...action, resolution: top }).success, kind).toBe(false);
    }
    expect(zRepoPath.safeParse(".").success).toBe(false);
  });
  it.each(["/etc/passwd", "../x", "a/../b", "./a", "a//b", "a/", "", "a\\b", "a\0b"])("refuses the repository path %j", (p) => {
    expect(zRepoPath.safeParse(p).success).toBe(false);
  });
});

describe("POL-2 POL-13 action", () => {
  it("refuses a class below the class of the action, and force for other actions", () => {
    expect(zAction.safeParse(ACTION).success).toBe(true);
    expect(zAction.safeParse({ ...ACTION, class: "read" }).success).toBe(false);
    expect(zAction.safeParse({ ...ACTION, forced: true }).success).toBe(false);
    expect(zAction.safeParse({ ...ACTION, forced: true, class: "destructive" }).success).toBe(true);
    expect(zAction.safeParse({ ...READ_ACTION, forced: true }).success).toBe(false);
  });
  it("a different input gives a different digest", () => {
    expect(actionDigest("fs.write", "a", { text: "1" })).not.toBe(actionDigest("fs.write", "a", { text: "2" }));
  });
});

describe("task and plan", () => {
  it("RUN-1 refuses a task with no criterion, or a criterion with no proof", () => {
    const bad: object[] = [
      { criteria: [] },
      { criteria: [{ text: "It works." }] },
      { criteria: [{ text: "It works.", proof: { type: "trust" } }] },
      { criteria: [{ text: "It works.", proof: { type: "test" } }] },
      { criteria: [{ text: "It works.", proof: { type: "test", test: "../outside.ts" } }] },
      { category: "other" },
      { goal: "" },
    ];
    for (const b of bad) expect(() => taskFormat.write({ ...TASK, ...b })).toThrow();
  });
  it("RUN-14 red-green needs a failed assertion on the target commit and a pass on the candidate", () => {
    expect(proposedProof("bug repair")).toBe("red-green");
    const ends = ["passed", "assertion-failed", "build-error", "import-error", "other-error"] as const;
    const proved = ends.flatMap((a) => ends.filter((b) => redGreenProves(a, b)).map((b) => [a, b]));
    expect(proved).toEqual([["assertion-failed", "passed"]]);
  });
  it("RUN-31 a plan needs an ID, a version, a task hash, steps, and modules with paths", () => {
    const plan = makePlan("0042");
    for (const key of Object.keys(plan)) {
      const rest = Object.fromEntries(Object.entries(plan).filter(([k]) => k !== key));
      expect(() => planFormat.write(rest), key).toThrow();
    }
    expect(() => planFormat.write({ ...plan, modules: [{ name: "all", paths: [] }] })).toThrow();
    expect(() => planFormat.write({ ...plan, modules: [{ name: "all", paths: ["../**"] }] })).toThrow();
  });
});

describe("evidence, manifest, configuration, and decision", () => {
  it("VER-4 evidence has the candidate commit and a content hash, and is stale for a different commit", () => {
    const e = makeEvidence("0042");
    expect(zEvidenceItem.safeParse(e).success).toBe(true);
    expect(zEvidenceItem.safeParse({ ...e, candidate_sha: "abc123" }).success).toBe(false);
    expect(zEvidenceItem.safeParse({ ...e, content_hash: "sha256:abc" }).success).toBe(false);
    expect(isStale(e, e.candidate_sha)).toBe(false);
    expect(isStale(e, commit("new"))).toBe(true);
  });
  it("VER-13 VER-4 evidence states its origin and its environment, and has no default for them", () => {
    const e = makeEvidence("0042");
    const permitted = [["harness", "none"], ["harness", "container"], ["candidate", "container"], ["candidate", "host"]];
    for (const origin of ["harness", "candidate"]) for (const environment of ["none", "container", "host"])
      expect(zEvidenceItem.safeParse({ ...e, origin, environment }).success, `${origin} ${environment}`)
        .toBe(permitted.some(([o, v]) => o === origin && v === environment));
    for (const key of ["origin", "environment"]) {
      expect(zEvidenceItem.safeParse(Object.fromEntries(Object.entries(e).filter(([k]) => k !== key))).success).toBe(false);
      expect(zEvidenceItem.safeParse({ ...e, [key]: "unknown" }).success).toBe(false);
    }
  });
  it("ORG-1 an evidence record names its organization, team, and run", () => {
    for (const key of ["org_id", "team_id", "run_id", "scope"])
      expect(zEvidenceItem.safeParse(Object.fromEntries(Object.entries(makeEvidence("0042")).filter(([k]) => k !== key))).success).toBe(false);
  });
  it("CTX-1 CTX-2 each manifest names the manifest before it", () => {
    const second = { ...MANIFEST, phase: "running" as const, previous_manifest_hash: manifestHash(MANIFEST) };
    const third = { ...second, phase: "repairing" as const, candidate_sha: commit("c"), previous_manifest_hash: manifestHash(second) };
    expect(brokenLink([MANIFEST, second, third])).toBe(-1);
    expect(brokenLink([MANIFEST, third])).toBe(1);
    expect(brokenLink([second])).toBe(0);
    expect(brokenLink([])).toBe(-1);
    expect(() => manifestFormat.write({ ...third, candidate_sha: undefined })).toThrow();
  });
  it("CTX-2 refuses an item with no reason, or with lines in the wrong order", () => {
    const item = MANIFEST.items[0];
    expect(() => manifestFormat.write({ ...MANIFEST, items: [{ ...item, reason: "" }] })).toThrow();
    expect(() => manifestFormat.write({ ...MANIFEST, items: [{ ...item, lines: [9, 3] }] })).toThrow();
    expect(manifestFormat.write({ ...MANIFEST, items: [{ ...item, lines: [3, 3] }] }).items[0]?.lines).toEqual([3, 3]);
  });
  it("EVAL-9 each part of the configuration changes its hash, and an unknown model is a stated fact", () => {
    const base = configHash(IDENTITY);
    const changes = [
      { engine: { ...IDENTITY.engine, version: "2" } }, { prompt_hash: hash("p2") }, { policy_hash: hash("p3") },
      { model: { snapshot: "unknown" as const, alias: "default" } }, { tools: { bash: "2" } }, { skills: { a: hash("a") } },
      { first_manifest_hash: hash("m") }, { verifier_version: "2" }, { repository_commit: commit("r") },
      { sandbox_image_digest: hash("i2") }, { context_strategy: { id: "static", version: "2" } },
      { budget: { ...IDENTITY.budget, steps: 61 } },
    ];
    const hashes = changes.map((c) => configHash(zConfigIdentity.parse({ ...IDENTITY, ...c })));
    expect(new Set([base, ...hashes]).size).toBe(changes.length + 1);
    expect(zConfigIdentity.safeParse({ ...IDENTITY, model: {} }).success).toBe(false);
  });
  it("RUN-29 a pending decision has a kind, an origin, and an expiry time after the request", () => {
    for (const d of [makeDecision("1"), makeQuestion("1"), makeVerification("1")]) expect(zPendingDecision.safeParse(d).success).toBe(true);
    expect(zPendingDecision.safeParse(makeDecision("1", { expires_at: at(0) })).success).toBe(false);
    expect(zPendingDecision.safeParse({ ...makeDecision("1"), from_state: "pr_open" }).success).toBe(false);
    expect(zPendingDecision.safeParse({ ...makeVerification("1"), from_state: "running" }).success).toBe(false);
    expect(zPendingDecision.safeParse({ ...makeDecision("1"), action_digest: undefined }).success).toBe(false);
  });
});
