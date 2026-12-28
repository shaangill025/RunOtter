import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CAUSES, END_STATES, RUN_STATES, TRANSITIONS, type Cause, type RunState, isEndState, transition } from "../../src/index.ts";
import { seeded } from "../seed.ts";

const ORIGINS = ["planning", "running", "checking", "repairing"] as const;

/** The table of SPEC.md section 6, written again by hand. A change to the code must agree with it. */
const SPEC: [RunState, Cause, 0 | 1 | "any", RunState][] = [
  ["created", "started", "any", "preparing"],
  ["preparing", "prepared", "any", "planning"],
  ["planning", "plan_proposed", "any", "awaiting_plan_approval"],
  ["awaiting_plan_approval", "plan_revision_requested", "any", "planning"],
  ["awaiting_plan_approval", "plan_approved", 1, "running"],
  ["awaiting_plan_approval", "plan_approved", 0, "planned"],
  ["awaiting_plan_approval", "plan_refused", "any", "failed"],
  ["running", "session_ended", "any", "checking"],
  ["repairing", "session_ended", "any", "checking"],
  ["checking", "checks_passed", "any", "pr_open"],
  ["checking", "checks_failed", "any", "repairing"],
  ["checking", "approval_invalid", "any", "planning"],
  ["planning", "decision_requested", "any", "awaiting_decision"],
  ["running", "decision_requested", "any", "awaiting_decision"],
  ["checking", "decision_requested", "any", "awaiting_decision"],
  ["repairing", "decision_requested", "any", "awaiting_decision"],
  ["awaiting_decision", "approval_invalid", "any", "planning"],
  ["awaiting_decision", "decision_expired", "any", "failed"],
  ["pr_open", "pr_merged", "any", "merged"],
  ["pr_open", "pr_closed", "any", "closed"],
];
const WORKING: RunState[] = [
  "created", "preparing", "planning", "awaiting_plan_approval", "running", "awaiting_decision", "checking", "repairing", "pr_open",
];

function expected(state: RunState, cause: Cause, tier: 0 | 1, origin: RunState): RunState | undefined {
  if (state === "awaiting_decision" && cause === "decision_resolved") return origin;
  const row = SPEC.find(([s, c, t]) => s === state && c === cause && (t === "any" || t === tier));
  if (row) return row[3];
  if (!WORKING.includes(state)) return undefined;
  if (cause === "limit_reached" || cause === "error") return "failed";
  return cause === "stop_command" || cause === "pr_merged" || cause === "pr_closed" ? "cancelled" : undefined;
}

describe("RUN-22 transition table", () => {
  it("gives the state of SPEC.md for each state, cause, tier, and origin, and refuses all others", () => {
    let permitted = 0;
    for (const state of RUN_STATES)
      for (const cause of CAUSES)
        for (const tier of [0, 1] as const)
          for (const origin of ORIGINS) {
            const want = expected(state, cause, tier, origin);
            const got = transition({ state, tier, origin }, cause);
            expect(got.ok ? got.to : undefined, `${state} ${cause} tier ${tier} from ${origin}`).toBe(want);
            if (got.ok) permitted++;
          }
    expect(permitted).toBeGreaterThan(0);
  });
  it("has no second row for the same state, cause, and tier", () => {
    const keys = TRANSITIONS.flatMap((t) => (t.tier === undefined ? [0, 1] : [t.tier]).map((n) => `${t.from} ${t.cause} ${n}`));
    expect(new Set(keys).size).toBe(keys.length);
  });
  it("has no transition out of an end state", () => {
    expect(TRANSITIONS.filter((t) => isEndState(t.from))).toEqual([]);
    expect(END_STATES).toHaveLength(5);
  });
  it("cannot go back from a decision if the origin is not known", () => {
    expect(transition({ state: "awaiting_decision", tier: 1 }, "decision_resolved").ok).toBe(false);
  });
});

describe("RUN-34 POL-21 tier", () => {
  it("each sequence of causes with tier 0 stays out of the states that can write", () => {
    const canWrite: RunState[] = ["running", "repairing", "checking", "pr_open", "merged"];
    const reachable = (tier: 0 | 1) => {
      const seen = new Set<RunState>(["created"]);
      for (const s of seen)
        for (const c of CAUSES)
          for (const origin of ORIGINS.filter((o) => seen.has(o))) {
            const r = transition({ state: s, tier, origin }, c);
            if (r.ok) seen.add(r.to);
          }
      for (const c of CAUSES)
        for (const s of [...seen]) {
          const r = transition({ state: s, tier }, c);
          if (r.ok) seen.add(r.to);
        }
      return seen;
    };
    expect(canWrite.filter((s) => reachable(0).has(s))).toEqual([]);
    expect(reachable(1).has("planned")).toBe(false);
  });
  it("RUN-22 each generated sequence ends in a known state, and an end state stays", async () => {
    await fc.assert(
      fc.property(fc.array(fc.constantFrom(...CAUSES), { maxLength: 60 }), fc.constantFrom(0 as const, 1 as const), (causes, tier) => {
        let state: RunState = "created";
        let origin: (typeof ORIGINS)[number] | undefined;
        for (const cause of causes) {
          const before: RunState = state;
          const r = transition({ state, tier, origin }, cause);
          if (r.ok) {
            if (r.to === "awaiting_decision") origin = ORIGINS.find((o) => o === before);
            state = r.to;
          }
          if (isEndState(before)) expect(state).toBe(before);
          expect(RUN_STATES).toContain(state);
        }
      }),
      seeded(1000),
    );
  });
});
