import { describe, expect, it } from "vitest";
import { type EventType, type Payload, type Plan, type Task, configHash, planHash, publicationHistory, rebuildRun, taskHash } from "../../src/index.ts";
import {
  CHANGED_TASK, CONFIG_HASH, HISTORIES, IDENTITY, POLICY, RunDriver, RunLog, SCANNER, TASK, commit, hash, makePlan, makePolicy,
} from "../../testing/index.ts";

const next = <T extends EventType>(log: RunLog, type: T, payload: Payload<T>) => () => rebuildRun([...log.events, log.make(type, payload)]);
const scan = (over: Partial<Payload<"secret.scan">> = {}): Payload<"secret.scan"> =>
  ({ phase: "start", commit_sha: commit("target"), scanner: SCANNER, result: "clean", findings: [], ...over });
const config: Payload<"config.recorded"> = { identity: IDENTITY, config_hash: CONFIG_HASH, assurance: { status: "not-calculated" } };
const PREPARED = { from: "preparing", to: "planning", cause: "prepared" } as const;

describe("POL-15 the policy of a run", () => {
  it("is recorded one time, in preparing, before the configuration, and the replay gives it back", () => {
    const { log } = HISTORIES.preparing();
    expect(next(log, "config.recorded", config)).toThrow("policy.recorded");
    log.add("policy.recorded", { policy: POLICY });
    expect(rebuildRun(log.events).policy).toEqual(POLICY);
    expect(next(log, "policy.recorded", { policy: POLICY })).toThrow("one time");
    expect(next(HISTORIES.planning().log, "policy.recorded", { policy: POLICY })).toThrow("one time");
  });
  it("has the same hash in the configuration and in each decision", () => {
    const { log } = HISTORIES.preparing();
    log.add("policy.recorded", { policy: makePolicy({ keep_days: 1 }) });
    expect(next(log, "config.recorded", config)).toThrow("the same hash");
    const decision = (policy_hash: Payload<"action.decision">["policy_hash"]): Payload<"action.decision"> =>
      ({ action: { kind: "git.push", class: "write", target: "main", digest: hash("a") }, decision: "deny", rule_id: "r", policy_hash });
    const running = HISTORIES.running().log;
    expect(next(running, "action.decision", decision(POLICY.hash))().state).toBe("running");
    expect(next(running, "action.decision", decision(hash("other")))).toThrow("different policy");
  });
  it("POL-21 has the tier of the run", () => {
    expect(next(HISTORIES.preparing().log, "policy.recorded", { policy: makePolicy({ tier: 0 }) })).toThrow("different tier");
  });
  it("a snapshot that does not agree with its hash is not valid", () => {
    const { log } = HISTORIES.preparing();
    expect(() => log.make("policy.recorded", { policy: { ...POLICY, tier: 0 } })).toThrow();
    expect(configHash({ ...IDENTITY, policy_hash: makePolicy({ keep_days: 1 }).hash })).not.toBe(CONFIG_HASH);
  });
});

describe("SEC-6 the secret scan", () => {
  const ready = () => HISTORIES.preparing().log.add("policy.recorded", { policy: POLICY });
  it("planning needs a clean scan of the start commit, and the newest scan applies", () => {
    expect(next(ready().add("config.recorded", config), "run.state", PREPARED)).toThrow("clean secret scan");
    const found = [{ rule: "key", path: "a.ts", line: 1, fingerprint: "f", permitted: false }];
    const last = (...results: Payload<"secret.scan">[]) => {
      const log = ready();
      for (const r of results) log.add("secret.scan", r);
      return next(log.add("config.recorded", config), "run.state", PREPARED);
    };
    expect(last(scan({ result: "error" }), scan())().state).toBe("planning");
    expect(last(scan(), scan({ result: "found", findings: found }))).toThrow("clean secret scan");
  });
  it("refuses a scan of a different commit, or in a different state", () => {
    expect(next(ready(), "secret.scan", scan({ commit_sha: commit("other") }))).toThrow("different commit");
    expect(next(ready(), "secret.scan", scan({ phase: "publication" }))).toThrow("not possible now");
    const d = HISTORIES.checking();
    expect(next(d.log, "secret.scan", scan())).toThrow("not possible now");
    expect(next(d.log, "secret.scan", scan({ phase: "publication", commit_sha: commit("old") }))).toThrow("different commit");
  });
  it("a publication needs a clean scan of the candidate commit, and not of an earlier one", () => {
    const publication = (d: RunDriver): Payload<"publication.completed"> => ({ pr_id: "17", branch: "agent/0042", candidate_sha: d.candidate });
    const d = HISTORIES.checking().check("passed").proof();
    expect(next(d.log, "publication.completed", publication(d))).toThrow("no clean secret scan");
    d.scan("publication", "error");
    expect(next(d.log, "publication.completed", publication(d))).toThrow("no clean secret scan");
    d.scan("publication");
    expect(next(d.log, "publication.completed", publication(d))().pr_id).toBe("17");
    const later = HISTORIES.checking().scan("publication").steps("checks_failed", "session_ended").check("passed").proof();
    expect(next(later.log, "publication.completed", publication(later))).toThrow("no clean secret scan");
  });
});

describe("RUN-9 each criterion needs its result before the publication", () => {
  const with_ = (criteria: Task["criteria"]) => {
    const task: Task = { ...TASK, criteria };
    const d = new RunDriver({ task, task_hash: taskHash(task) });
    d.task = task;
    d.steps("started", "prepared", "plan_proposed", "plan_approved", "session_ended").check("passed").scan("publication");
    return { d, publish: () => next(d.log, "publication.completed", { pr_id: "17", branch: "agent/0042", candidate_sha: d.candidate }) };
  };
  const result = (d: RunDriver, check_id: string, source: Payload<"check.result">["source"]) =>
    ({ check_id, candidate_sha: d.candidate, result: "passed", source }) as const;

  it("a review by a person stays open and does not stop the publication", () => {
    expect(with_([{ text: "It is clear.", proof: { type: "human-review" } }]).publish()().pr_id).toBe("17");
  });
  it("a verify script gives its own result, and a test gives a proof", () => {
    const { d, publish } = with_([{ text: "The view is correct.", proof: { type: "verify", script: "view" } }, { text: "The rate is correct.", proof: { type: "test", test: "a.test.ts" } }]);
    expect(publish()).toThrow("verify-view has no result");
    d.check("passed", "verify-view");
    expect(publish()).toThrow("proof-1 has no result");
    const proof = { type: "proof", criterion: 1, proof_type: "test", candidate_end: "passed", output_hash: hash("o") } as const;
    d.log.add("check.result", result(d, "proof-1", proof));
    expect(publish()().pr_id).toBe("17");
  });
  it("refuses a proof for a criterion that has a different type or does not exist", () => {
    const { d } = with_([{ text: "It is clear.", proof: { type: "human-review" } }]);
    for (const criterion of [0, 1])
      expect(next(d.log, "check.result", result(d, `proof-${criterion}`, { type: "proof", criterion, proof_type: "test", candidate_end: "passed", output_hash: hash("o") }))).toThrow("no such proof");
  });
  it("a failed proof is a failed check, so a repair is possible", () => {
    const { log } = HISTORIES.checking().proof("failed");
    expect(next(log, "run.state", { from: "checking", to: "repairing", cause: "checks_failed" })().state).toBe("repairing");
  });
});

describe("RUN-12 RUN-10 sessions and the history for the PR", () => {
  it("only a later session can have a volume that was made again", () => {
    const { log } = HISTORIES.running();
    const started = { event: "started", phase: "running", session_id: "s", volume: "remade" } as const;
    expect(next(log, "engine.session", started)).toThrow("only a recovery");
    log.add("engine.session", { event: "started", phase: "running", session_id: "r" });
    expect(next(log, "engine.session", started)().state).toBe("running");
  });
  it("gives the end of each plan, the repairs, and the active time until the last check, with no clock", () => {
    const d = new RunDriver()
      .steps("started", "prepared", "plan_proposed", "plan_revision_requested", "plan_proposed", "plan_approved", "session_ended", "checks_failed", "session_ended", "approval_invalid")
      .steps("plan_proposed", "plan_approved", "session_ended").verified();
    const history = publicationHistory(d.log.events);
    expect(history.plans.map((p) => [p.version, p.end])).toEqual([[1, "revision-requested"], [2, "path-outside-modules"], [3, "approved"]]);
    expect(history.repair_cycles).toBe(1);
    d.log.minute += 500;
    d.log.add("publication.completed", { pr_id: "17", branch: "agent/0042", candidate_sha: d.candidate });
    expect(publicationHistory(d.log.events)).toEqual(history);
    expect(publicationHistory(HISTORIES.awaiting_plan_approval().log.events)).toEqual({ plans: [{ plan_id: "0042-p1", version: 1, end: "open" }], repair_cycles: 0, active_ms: 0 });
  });
  it("RUN-31 the assumptions and the non-goals are part of the plan that the person approves", () => {
    const plan = makePlan("0042");
    expect(planHash({ ...plan, assumptions: [] })).not.toBe(planHash(plan));
    expect(planHash({ ...plan, non_goals: [] })).not.toBe(planHash(plan));
  });
});

describe("RUN-24 an answer with no changed task", () => {
  it("cannot make the approval of the plan not valid", () => {
    const invalidated = (log: RunLog, task: Task) => {
      const plan = rebuildRun(log.events).plans[0] as Plan;
      return next(log, "plan.invalidated", { plan_id: plan.id, plan_hash: planHash(plan), cause: "task_changed", task_hash: taskHash(task) });
    };
    const asked = () => HISTORIES.running().ask("question").log;
    const answer = { decision_id: "dec-1", kind: "question", result: "answered", answer: "Up." } as const;
    expect(invalidated(asked().add("decision.resolved", answer), TASK)).toThrow("the cause");
    expect(invalidated(asked().add("decision.resolved", { ...answer, task: CHANGED_TASK, task_hash: taskHash(CHANGED_TASK) }), CHANGED_TASK)().approved_plan_id).toBeUndefined();
  });
});
