// @req RUN-6, RUN-23, RUN-24, RUN-30, RUN-32
import type { Action } from "../schemas/action.ts";
import type { PendingDecision } from "../schemas/decision.ts";
import type { Payload } from "../schemas/events.ts";
import type { Plan } from "../schemas/plan.ts";
import { type Task, taskHash } from "../schemas/task.ts";
import type { RunState } from "./states.ts";

export type Resolution = Payload<"decision.resolved">;
export type Refusal = { ok: false; reason: "unknown-decision" | "resolved" | "expired" | "wrong-kind" };

/** `now` is always an input: this package does not read a clock. The expiry time itself is expired. */
export function isExpired(decision: PendingDecision, now: number): boolean {
  return now >= Date.parse(decision.expires_at);
}

export type PersonAnswer =
  | { type: "decide"; decision_id: string; result: "allow" | "deny"; reason?: string }
  | { type: "answer"; decision_id: string; answer: string; task?: Task };

/** `harness decide` and `harness answer`. `pending` is the open decision of the run; `resolvedIds` are the earlier ones. */
export function resolveByPerson(
  pending: PendingDecision | undefined,
  resolvedIds: ReadonlySet<string>,
  input: PersonAnswer,
  now: number,
): { ok: true; resolution: Resolution } | Refusal {
  if (resolvedIds.has(input.decision_id)) return { ok: false, reason: "resolved" };
  if (pending?.id !== input.decision_id) return { ok: false, reason: "unknown-decision" };
  if (isExpired(pending, now)) return { ok: false, reason: "expired" };
  const decision_id = pending.id;
  if (input.type === "answer") {
    if (pending.kind !== "question") return { ok: false, reason: "wrong-kind" };
    const task = input.task === undefined ? {} : { task: input.task, task_hash: taskHash(input.task) };
    return { ok: true, resolution: { decision_id, kind: "question", result: "answered", answer: input.answer, ...task } };
  }
  if (pending.kind === "question") return { ok: false, reason: "wrong-kind" };
  const reason = input.reason === undefined ? {} : { reason: input.reason };
  return { ok: true, resolution: { decision_id, kind: pending.kind, result: input.result, ...reason } };
}

export function resolveByExpiry(pending: PendingDecision, now: number): Resolution | undefined {
  return isExpired(pending, now) ? { decision_id: pending.id, kind: pending.kind, result: "expired" } : undefined;
}

/**
 * The cause of the transition out of `awaiting_decision`.
 * An expired permission is a deny and the run continues. An expired question continues only if it does not block.
 * The scope changes only through a task that the person gave, never through the text of the answer.
 */
export function causeAfter(pending: PendingDecision, resolution: Resolution): "decision_resolved" | "decision_expired" | "approval_invalid" {
  if (resolution.result === "expired")
    return pending.kind === "verification" || (pending.kind === "question" && pending.blocking) ? "decision_expired" : "decision_resolved";
  return resolution.kind === "question" && resolution.task !== undefined ? "approval_invalid" : "decision_resolved";
}

/** A permission applies to one action digest, one actor, and one run, before its expiry time. */
export function permits(
  decision: PendingDecision,
  resolution: Resolution,
  request: { action: Pick<Action, "digest">; actor_id: string; run_id: string },
  now: number,
): boolean {
  return (
    decision.kind === "permission" &&
    resolution.kind === "permission" &&
    resolution.decision_id === decision.id &&
    resolution.result === "allow" &&
    decision.action_digest === request.action.digest &&
    decision.actor_id === request.actor_id &&
    decision.run_id === request.run_id &&
    !isExpired(decision, now)
  );
}

export type PlanCommandResult = { ok: true } | { ok: false; reason: "wrong-state" | "unknown-plan" | "not-newest" };

/** The check for `harness approve`, `revise`, and `refuse`. */
export function checkPlanCommand(state: RunState, plans: readonly Plan[], planId: string): PlanCommandResult {
  if (!plans.some((p) => p.id === planId)) return { ok: false, reason: "unknown-plan" };
  if (plans.at(-1)?.id !== planId) return { ok: false, reason: "not-newest" };
  return state === "awaiting_plan_approval" ? { ok: true } : { ok: false, reason: "wrong-state" };
}
