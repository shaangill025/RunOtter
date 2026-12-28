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
  it("contains the 28 types of SPEC.md", () => {
    expect(EVENT_TYPES).toHaveLength(28);
  });
  it.each(EVENT_TYPES)("%s: accepts a valid payload and gives it back unchanged", (type) => {
    expect(zEvent.parse(event(type))).toEqual(event(type));
  });
  it.each(EVENT_TYPES)("%s: refuses an unknown field, an empty payload, and the payload of a different type", (type) => {
    expect(ok(event(type, { ...PAYLOAD_SAMPLES[type], extra: 1 }))).toBe(false);
    expect(ok(event(type, {}))).toBe(false);
    const accepted = EVENT_TYPES.filter((t) => ok(event(type, PAYLOAD_SAMPLES[t])));
    // plan.approved and plan.refused have the same fields.
    expect(accepted).toEqual(type === "plan.approved" || type === "plan.refused" ? ["plan.approved", "plan.refused"] : [type]);
  });
  it.each(EVENT_TYPES)("%s: refuses the payload if a necessary field is absent", (type) => {
    const sample = PAYLOAD_SAMPLES[type] as Record<string, unknown>;
    const optional = ["input_tokens", "output_tokens"];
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
    const c = { check_id: "guard", candidate_sha: commit("c"), source: { type: "person", decision_id: "d", reason: "Keep the test." } };
    expect(ok(event("check.result", { ...c, result: "failed" }))).toBe(true);
    expect(ok(event("check.result", { ...c, result: "passed" }))).toBe(false);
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
