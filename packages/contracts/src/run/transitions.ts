// @req RUN-22, RUN-34, POL-21
import type { DecisionOrigin } from "../schemas/decision.ts";
import type { Tier } from "../schemas/policy.ts";
import { type Cause, type RunState, WORKING_STATES } from "./states.ts";

export interface Transition {
  readonly from: RunState;
  readonly cause: Cause;
  /** `origin`: the state that the run waited in before the decision. */
  readonly to: RunState | "origin";
  /** The transition is only for this tier. */
  readonly tier?: Tier;
}

const each = (from: readonly RunState[], cause: Cause, to: RunState): Transition[] => from.map((f) => ({ from: f, cause, to }));
const CAN_WAIT: readonly DecisionOrigin[] = ["planning", "running", "checking", "repairing"];

/** The one table of permitted transitions. A transition that is not here is refused. */
export const TRANSITIONS: readonly Transition[] = [
  { from: "created", cause: "started", to: "preparing" },
  { from: "preparing", cause: "prepared", to: "planning" },
  { from: "planning", cause: "plan_proposed", to: "awaiting_plan_approval" },
  { from: "awaiting_plan_approval", cause: "plan_revision_requested", to: "planning" },
  { from: "awaiting_plan_approval", cause: "plan_approved", to: "running", tier: 1 },
  { from: "awaiting_plan_approval", cause: "plan_approved", to: "planned", tier: 0 },
  { from: "awaiting_plan_approval", cause: "plan_refused", to: "failed" },
  { from: "running", cause: "session_ended", to: "checking" },
  { from: "repairing", cause: "session_ended", to: "checking" },
  { from: "checking", cause: "checks_passed", to: "pr_open" },
  { from: "checking", cause: "checks_failed", to: "repairing" },
  { from: "checking", cause: "approval_invalid", to: "planning" },
  ...each(CAN_WAIT, "decision_requested", "awaiting_decision"),
  { from: "awaiting_decision", cause: "decision_resolved", to: "origin" },
  { from: "awaiting_decision", cause: "approval_invalid", to: "planning" },
  { from: "awaiting_decision", cause: "decision_expired", to: "failed" },
  { from: "pr_open", cause: "pr_merged", to: "merged" },
  { from: "pr_open", cause: "pr_closed", to: "closed" },
  // The PR of the chain ended while this run was not in pr_open (RUN-28).
  ...each(WORKING_STATES.filter((s) => s !== "pr_open"), "pr_merged", "cancelled"),
  ...each(WORKING_STATES.filter((s) => s !== "pr_open"), "pr_closed", "cancelled"),
  ...each(WORKING_STATES, "limit_reached", "failed"),
  ...each(WORKING_STATES, "error", "failed"),
  ...each(WORKING_STATES, "stop_command", "cancelled"),
];

export type TransitionResult = { ok: true; to: RunState } | { ok: false; reason: string };

export interface TransitionInput {
  state: RunState;
  tier: Tier;
  /** Necessary in `awaiting_decision`. */
  origin?: DecisionOrigin | undefined;
}

export function transition(input: TransitionInput, cause: Cause): TransitionResult {
  const row = TRANSITIONS.find((t) => t.from === input.state && t.cause === cause && (t.tier === undefined || t.tier === input.tier));
  if (row === undefined) return { ok: false, reason: `${cause} is not permitted in ${input.state}` };
  if (row.to !== "origin") return { ok: true, to: row.to };
  return input.origin === undefined
    ? { ok: false, reason: "the state that the run waited in is not known" }
    : { ok: true, to: input.origin };
}
