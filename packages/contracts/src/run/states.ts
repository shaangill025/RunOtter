import { z } from "zod";

export const WORKING_STATES = [
  "created", "preparing", "planning", "awaiting_plan_approval", "running", "awaiting_decision", "checking",
  "repairing", "pr_open",
] as const;
export const END_STATES = ["planned", "merged", "closed", "failed", "cancelled"] as const;
export const RUN_STATES = [...WORKING_STATES, ...END_STATES] as const;

export const zRunState = z.enum(RUN_STATES);
export const zEndState = z.enum(END_STATES);
export type RunState = z.infer<typeof zRunState>;
export type EndState = z.infer<typeof zEndState>;

export function isEndState(state: RunState): state is EndState {
  return (END_STATES as readonly string[]).includes(state);
}

export const CAUSES = [
  "started", "prepared", "plan_proposed", "plan_revision_requested", "plan_approved", "plan_refused",
  "session_ended", "checks_passed", "checks_failed", "approval_invalid", "decision_requested", "decision_resolved",
  "decision_expired", "pr_merged", "pr_closed", "limit_reached", "error", "stop_command",
] as const;
export const zCause = z.enum(CAUSES);
export type Cause = z.infer<typeof zCause>;
