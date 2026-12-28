import { describe, expect, it } from "vitest";
import {
  EVENT_TYPES, type EventType, PAYLOADS, SchemaVersionError, eventFormat, recordDigest, zEnvelope, zEvent,
} from "../../src/index.ts";
import { CHANGED_TASK, CONFIG_HASH, IDENTITY, MANIFEST, PAYLOAD_SAMPLES, RunLog, commit, hash, makeInit, makePlan } from "../../testing/index.ts";

const event = (type: EventType, payload: unknown = PAYLOAD_SAMPLES[type], envelope: object = {}) => ({
  envelope: {
    id: "evt-1", schema_version: 1, seq: 1, ts: "2027-01-04T09:00:00Z", type, org_id: "my-co", scope: "run",
    team_id: "core", actor_id: "me", run_id: "0042", ...envelope,
  },
  payload,
});
const ok = (v: unknown) => zEvent.safeParse(v).success;

describe("EVT-7 event types", () => {
  it("contains the 30 types of SPEC.md", () => {
    expect(EVENT_TYPES).toHaveLength(30);
  });
  it.each(EVENT_TYPES)("%s: accepts a valid payload and gives it back unchanged", (type) => {
    expect(zEvent.parse(event(type))).toEqual(event(type));
  });
  it.each(EVENT_TYPES)("%s: refuses an unknown field, an empty payload, and the payload of a different type", (type) => {
    expect(ok(event(type, { ...PAYLOAD_SAMPLES[type], extra: 1 }))).toBe(false);
    expect(ok(event(type, {}))).toBe(false);
    const accepted = EVENT_TYPES.filter((t) => ok(event(type, PAYLOAD_SAMPLES[t])));
    // plan.approved can have the fields of plan.refused.
    expect(accepted).toEqual(type === "plan.approved" || type === "plan.refused" ? ["plan.approved", "plan.refused"] : [type]);
  });
  it.each(EVENT_TYPES)("%s: refuses the payload if a necessary field is absent", (type) => {
    const sample = PAYLOAD_SAMPLES[type] as Record<string, unknown>;
    const optional = ["usage"];
    for (const key of Object.keys(sample).filter((k) => !optional.includes(k))) {
      const rest = Object.fromEntries(Object.entries(sample).filter(([k]) => k !== key));
      expect(PAYLOADS[type].safeParse(rest).success, key).toBe(false);
    }
  });
  it("refuses an unknown type", () => {
    expect(ok({ ...event("outcome"), envelope: { ...event("outcome").envelope, type: "run.paused" } })).toBe(false);
  });
});

describe("EVT-2 envelope", () => {
  const run = event("outcome").envelope;
  it("ORG-1 a run event needs the team, the actor, the run, and the sequence number", () => {
    for (const key of ["org_id", "team_id", "actor_id", "run_id", "seq", "ts", "id", "schema_version"]) {
      const rest = Object.fromEntries(Object.entries(run).filter(([k]) => k !== key));
      expect(zEnvelope.safeParse(rest).success, key).toBe(false);
    }
  });
  it("refuses a field that does not apply, and a field with no value", () => {
    const org = { id: "e", schema_version: 1, ts: run.ts, type: "revocation.added", org_id: "my-co", scope: "organization" };
    expect(zEnvelope.safeParse(org).success).toBe(true);
    expect(zEnvelope.safeParse({ ...org, run_id: "0042" }).success).toBe(false);
    expect(zEnvelope.safeParse({ ...org, seq: 1 }).success).toBe(false);
    expect(zEnvelope.safeParse({ ...run, agent_id: null }).success).toBe(false);
    expect(zEnvelope.safeParse({ ...org, scope: "team" }).success).toBe(false);
    expect(zEnvelope.safeParse({ ...org, scope: "team", team_id: "core" }).success).toBe(true);
  });
  it("only a revocation can be outside a run", () => {
    expect(zEnvelope.safeParse({ id: "e", schema_version: 1, ts: run.ts, type: "outcome", org_id: "o", scope: "organization" }).success).toBe(false);
  });
  it("refuses a time that is not UTC, and a sequence number below 1", () => {
    for (const bad of [{ ts: "2027-01-04T09:00:00+02:00" }, { ts: "yesterday" }, { seq: 0 }, { seq: 1.5 }])
      expect(zEnvelope.safeParse({ ...run, ...bad }).success).toBe(false);
  });
  it("DAT-5 a reader refuses an event with a newer or missing version", () => {
    expect(() => eventFormat.read(event("outcome", undefined, { schema_version: 2 }))).toThrow(SchemaVersionError);
    expect(() => eventFormat.read({ payload: {} })).toThrow(SchemaVersionError);
    expect(eventFormat.read(event("outcome")).envelope.type).toBe("outcome");
  });
});

describe("payload rules", () => {
  it("RUN-35 the first event has the full start data", () => {
    const init = makeInit();
    for (const key of Object.keys(init)) {
      const rest = Object.fromEntries(Object.entries(init).filter(([k]) => k !== key));
      expect(ok(event("run.state", { to: "created", init: rest })), key).toBe(false);
    }
    expect(ok(event("run.state", { to: "created", init: { ...init, start_commit: commit("x") } }))).toBe(false);
    expect(ok(event("run.state", { to: "created", init: { ...init, start_commit: commit("x"), parent_run_id: "0041" } }))).toBe(true);
    expect(ok(event("run.state", { to: "created", init: { ...init, tier: 0, parent_run_id: "0041" } }))).toBe(false);
    expect(ok(event("run.state", { to: "created", init: { ...init, task: CHANGED_TASK } }))).toBe(false);
    expect(ok(event("run.state", { from: "planning", to: "created", cause: "error" }))).toBe(false);
  });
  it("RUN-35 only the cause limit_reached names a limit, and it must name one", () => {
    const s = { from: "running", to: "failed", cause: "limit_reached" };
    expect(ok(event("run.state", s))).toBe(false);
    expect(ok(event("run.state", { ...s, limit: "cost" }))).toBe(true);
    expect(ok(event("run.state", { ...s, cause: "error", limit: "cost" }))).toBe(false);
  });
  it.each<[EventType, unknown]>([
    ["config.recorded", { identity: { ...IDENTITY, verifier_version: "2" }, config_hash: CONFIG_HASH }],
    ["plan.proposed", { plan: makePlan("0042", 2), plan_hash: PAYLOAD_SAMPLES["plan.proposed"].plan_hash }],
    ["context.delivered", { reason: "start", manifest: MANIFEST, manifest_hash: hash("other") }],
  ])("EVT-7 %s: refuses a hash that does not agree with the content", (type, payload) => {
    expect(ok(event(type, payload))).toBe(false);
  });
  it("RUN-29 only an answered question has an answer or a changed task", () => {
    const q = { decision_id: "d", kind: "question" };
    expect(ok(event("decision.resolved", { ...q, result: "answered", answer: "Round up." }))).toBe(true);
    expect(ok(event("decision.resolved", { ...q, result: "answered" }))).toBe(false);
    expect(ok(event("decision.resolved", { ...q, result: "expired", answer: "x" }))).toBe(false);
    expect(ok(event("decision.resolved", { ...q, result: "expired", task: CHANGED_TASK, task_hash: hash("t") }))).toBe(false);
    expect(ok(event("decision.resolved", { ...q, result: "allow" }))).toBe(false);
  });
  it("GW-9 an uncertain settlement releases nothing", () => {
    const s = { ...PAYLOAD_SAMPLES["budget.settled"], certain: false };
    expect(ok(event("budget.settled", s))).toBe(false);
    expect(ok(event("budget.settled", { ...s, released_microusd: "0" }))).toBe(true);
  });
  it("POL-17 a revocation has no effect that gives a permission", () => {
    expect(ok(event("revocation.added", { revocation_id: "r", effect: { type: "allow", action: "git.push", patterns: ["main"] } }))).toBe(false);
  });
  it("RUN-21 an outcome is a revert, a defect, or an incident", () => {
    for (const outcome of ["revert", "defect", "incident"]) expect(ok(event("outcome", { outcome }))).toBe(true);
    expect(ok(event("outcome", { outcome: "good" }))).toBe(false);
  });
  it("a person can fail a check, but cannot make it pass", () => {
    const c = { check_id: "decision-d", candidate_sha: commit("c"), source: { type: "person", decision_id: "d", reason: "Keep the test." } };
    expect(ok(event("check.result", { ...c, result: "failed" }))).toBe(true);
    expect(ok(event("check.result", { ...c, result: "passed" }))).toBe(false);
  });
});

describe("EVT-7 rules of the events for M2", () => {
  const changed = (type: EventType, over: object) => ok(event(type, { ...PAYLOAD_SAMPLES[type], ...over }));
  const result = (over: object) => changed("check.result", over);

  it("VER-12 VER-18 exactly a command that exited has an exit code, and only such a command can pass", () => {
    const source = { type: "check", duration_ms: 1, output_hash: hash("o") };
    for (const end of ["timed-out", "memory-limit", "container-lost", "not-started"]) {
      expect(result({ result: "failed", source: { ...source, end } }), end).toBe(true);
      expect(result({ result: "passed", source: { ...source, end } }), end).toBe(false);
      expect(result({ result: "failed", source: { ...source, end, exit_code: 137 } }), end).toBe(false);
    }
    expect(result({ source: { ...source, end: "exited" } })).toBe(false);
  });

  it("RUN-14 the result of a proof agrees with its ends, for each combination", () => {
    const ends = ["passed", "assertion-failed", "build-error", "import-error", "other-error"] as const;
    const proof = (over: object, passed: boolean, check_id = "proof-0") =>
      result({ check_id, result: passed ? "passed" : "failed", source: { type: "proof", criterion: 0, output_hash: hash("o"), ...over } });
    for (const candidate_end of ends) {
      for (const target_end of ends) for (const passed of [true, false])
        expect(proof({ proof_type: "red-green", target_end, candidate_end }, passed)).toBe(passed === (target_end === "assertion-failed" && candidate_end === "passed"));
      expect(proof({ proof_type: "test", candidate_end }, true)).toBe(candidate_end === "passed");
    }
    expect(proof({ proof_type: "red-green", candidate_end: "passed" }, true)).toBe(false);
    expect(proof({ proof_type: "test", candidate_end: "passed", target_end: "passed" }, true)).toBe(false);
    expect(proof({ proof_type: "test", candidate_end: "passed" }, true, "proof-1")).toBe(false);
  });

  it("EVT-7 a check cannot have the ID of a proof or of a decision", () => {
    for (const check_id of ["proof-0", "decision-d"]) expect(result({ check_id }), check_id).toBe(false);
    for (const check_id of ["setup-install", "verify-view"]) expect(result({ check_id }), check_id).toBe(true);
  });

  it("SEC-6 clean means that each finding is permitted, and the event has no place for the value", () => {
    const finding = { rule: "key", path: "a.ts", line: 1, fingerprint: "f", permitted: false };
    const scan = (over: object) => changed("secret.scan", over);
    expect(scan({ findings: [finding] })).toBe(false);
    expect(scan({ findings: [finding], result: "found" })).toBe(true);
    expect(scan({ findings: [], result: "found" })).toBe(false);
    expect(scan({ findings: [{ ...finding, permitted: true }], result: "found" })).toBe(false);
    expect(scan({ findings: [], result: "error" })).toBe(true);
    expect(scan({ findings: [{ ...finding, value: "x" }], result: "found" })).toBe(false);
  });

  it("GIT-3 exactly the end of a PR names the person and the head commit", () => {
    const pr_end = { by: "me", by_kind: "person", head_commit: commit("h") };
    const move = (cause: string, to: string, over: object) => ok(event("run.state", { from: "pr_open", to, cause, ...over }));
    for (const [cause, to] of [["pr_merged", "merged"], ["pr_closed", "closed"]] as const) {
      expect(move(cause, to, { pr_end })).toBe(true);
      expect(move(cause, to, {})).toBe(false);
    }
    expect(move("stop_command", "cancelled", { pr_end })).toBe(false);
  });

  it("RUN-10 only a completed session that can change files has an explanation, with a size limit", () => {
    const end = { event: "ended", phase: "running", session_id: "s", result: "completed", explanation: "I changed the total." };
    expect(ok(event("engine.session", end))).toBe(true);
    for (const bad of [{ phase: "planning" }, { result: "stopped" }, { result: "error" }, { explanation: "" }, { explanation: "x".repeat(20_001) }])
      expect(ok(event("engine.session", { ...end, ...bad })), Object.keys(bad)[0]).toBe(false);
  });

  it("ASR-2 a run in M2 cannot record a level", () => {
    for (const assurance of [{ status: "confirmed", level: "A2" }, "A2", {}]) expect(changed("config.recorded", { assurance })).toBe(false);
  });

  it("GW-3 the output includes the reasoning tokens, and a use that is not known is absent", () => {
    const usage = { fresh: 1, "cache-write": 0, "cache-read": 0, output: 5 };
    expect(changed("model.call", { usage: { ...usage, reasoning: 5 } })).toBe(true);
    expect(changed("model.call", { usage: { ...usage, reasoning: 6 } })).toBe(false);
    expect(changed("model.call", { usage: undefined, result: "interrupted" })).toBe(true);
  });

  it("ORG-6 an approval shows the waiver that it used", () => {
    const waiver = { rule: "approver-differs-from-requester", owner: "me", expires: "2027-06-30" };
    expect(changed("plan.approved", { waiver })).toBe(true);
    expect(changed("plan.approved", { waiver: { ...waiver, expires: "June" } })).toBe(false);
    expect(changed("decision.resolved", { waiver })).toBe(true);
    expect(changed("decision.resolved", { result: "deny", waiver })).toBe(false);
  });
});

describe("EVT-10 digest of the execution record", () => {
  it("changes if an event changes, is absent, or has a different place", () => {
    const { events } = new RunLog().created().add("run.state", { from: "created", to: "preparing", cause: "started" });
    const digest = recordDigest(events);
    expect(recordDigest(structuredClone(events))).toBe(digest);
    expect(recordDigest([...events].reverse())).not.toBe(digest);
    expect(recordDigest(events.slice(1))).not.toBe(digest);
    const changed = structuredClone(events);
    if (changed[1]) changed[1].envelope.actor_id = "other";
    expect(recordDigest(changed)).not.toBe(digest);
  });
});
