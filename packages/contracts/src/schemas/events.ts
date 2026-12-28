// @req EVT-2, EVT-7, EVT-10, ORG-1, RUN-21, RUN-35, POL-17, GW-9
import { z } from "zod";
import { type Sha256, hashData } from "../formats/canonical.ts";
import { zMicroUsd, zMicroUsdDifference } from "../formats/money.ts";
import { VersionedSchema } from "../formats/version.ts";
import { zCause, zEndState, zRunState } from "../run/states.ts";
import { zAction, zActionKind, zDecisionValue } from "./action.ts";
import { zCommit, zCount, zId, zPhase, zPositive, zRepoPath, zSha256, zText, zTimestamp, zVersion1 } from "./common.ts";
import { configHash, zConfigIdentity } from "./config-identity.ts";
import { zPendingDecision } from "./decision.ts";
import { zEvidenceItem } from "./evidence.ts";
import { manifestHash, zContextManifest } from "./manifest.ts";
import { planHash, zPlan } from "./plan.ts";
import { zTier } from "./policy.ts";
import { taskHash, zTask } from "./task.ts";

const planRef = { plan_id: zId, plan_hash: zSha256 };
const settlement = { reservation_id: zId, price_list_version: zText };

/** The data that starts a run. With it, the state of a run needs only the events of the run. */
export const zRunInit = z
  .strictObject({
    repository: zText,
    task: zTask,
    task_hash: zSha256,
    engine: zId,
    tier: zTier,
    workflow: z.literal("single"),
    parent_run_id: zId.optional(),
    target_commit: zCommit,
    start_commit: zCommit,
  })
  .refine((i) => i.task_hash === taskHash(i.task), "task_hash is not the hash of the task")
  .refine((i) => i.parent_run_id !== undefined || i.start_commit === i.target_commit, "a run with no parent starts at the target commit")
  .refine((i) => i.parent_run_id === undefined || i.tier === 1, "a run with tier 0 cannot have a parent");
export type RunInit = z.infer<typeof zRunInit>;

export const PAYLOADS = {
  "run.state": z.union([
    z.strictObject({ to: z.literal("created"), init: zRunInit }),
    z.strictObject({
      from: zRunState,
      to: zRunState.exclude(["created"]),
      cause: zCause,
      /** The limit, for the cause `limit_reached`. */
      limit: z.enum(["steps", "cost", "daily_cost", "time", "tool_time", "repair_cycles", "plan_revisions", "questions"]).optional(),
      detail: zText.optional(),
    }).refine((s) => (s.limit !== undefined) === (s.cause === "limit_reached"), "exactly limit_reached names a limit"),
  ]),
  "config.recorded": z
    .strictObject({ identity: zConfigIdentity, config_hash: zSha256 })
    .refine((p) => p.config_hash === configHash(p.identity), "config_hash is not the hash of the identity"),
  "plan.proposed": z
    .strictObject({ plan: zPlan, plan_hash: zSha256 })
    .refine((p) => p.plan_hash === planHash(p.plan), "plan_hash is not the hash of the plan"),
  "plan.revision_requested": z.strictObject({ ...planRef, comment: zText }),
  "plan.approved": z.strictObject(planRef),
  "plan.refused": z.strictObject({ ...planRef, reason: zText.optional() }),
  "plan.invalidated": z.discriminatedUnion("cause", [
    z.strictObject({ ...planRef, cause: z.literal("task_changed"), task_hash: zSha256 }),
    z.strictObject({ ...planRef, cause: z.literal("path_outside_modules"), paths: z.array(zRepoPath).min(1) }),
  ]),
  "context.delivered": z
    .strictObject({
      reason: z.enum(["start", "revision", "repair", "recovery"]),
      manifest: zContextManifest,
      manifest_hash: zSha256,
    })
    .refine((p) => p.manifest_hash === manifestHash(p.manifest), "manifest_hash is not the hash of the manifest"),
  "engine.session": z.discriminatedUnion("event", [
    z.strictObject({ event: z.literal("started"), phase: zPhase, session_id: zText }),
    z.strictObject({ event: z.literal("ended"), phase: zPhase, session_id: zText, result: z.enum(["completed", "stopped", "error"]) }),
  ]),
  "action.requested": z.strictObject({ action: zAction }),
  "action.decision": z.strictObject({
    action: zAction,
    decision: zDecisionValue,
    rule_id: zText,
    policy_hash: zSha256,
    /** The revocation that gave this decision, if there is one (POL-17). */
    revocation_id: zId.optional(),
  }),
  "action.completed": z.strictObject({ action_digest: zSha256, duration_ms: zCount }),
  "action.failed": z.strictObject({ action_digest: zSha256, duration_ms: zCount, error: zText }),
  "decision.requested": z.strictObject({ decision: zPendingDecision }),
  "decision.resolved": z
    .discriminatedUnion("kind", [
      z.strictObject({ decision_id: zId, kind: z.literal("permission"), result: z.enum(["allow", "deny", "expired"]), reason: zText.optional() }),
      z.strictObject({ decision_id: zId, kind: z.literal("verification"), result: z.enum(["allow", "deny", "expired"]), reason: zText.optional() }),
      z.strictObject({
        decision_id: zId,
        kind: z.literal("question"),
        result: z.enum(["answered", "expired"]),
        answer: zText.optional(),
        /** The changed task of `harness answer --task` (RUN-24). */
        task: zTask.optional(),
        task_hash: zSha256.optional(),
      }),
    ])
    .refine((r) => r.kind !== "question" || (r.answer !== undefined) === (r.result === "answered"), "exactly an answered question has an answer")
    .refine((r) => r.kind !== "question" || r.task === undefined || r.result === "answered", "an expired question cannot change the task")
    .refine((r) => r.kind !== "question" || r.task_hash === (r.task && taskHash(r.task)), "task_hash is not the hash of the task"),
  "model.call": z.strictObject({
    call_id: zId,
    reservation_id: zId,
    model_alias: zId,
    model_snapshot: zText.optional(),
    result: z.enum(["completed", "failed", "interrupted"]),
    input_tokens: zCount.optional(),
    output_tokens: zCount.optional(),
    /** The size of the context that the harness supplied. Apart from the use that the engine reports (CTX-5). */
    supplied_context_tokens: zCount.optional(),
  }),
  "budget.reserved": z.strictObject({ ...settlement, call_id: zId, amount_microusd: zMicroUsd }),
  "budget.settled": z.strictObject({
    ...settlement,
    amount_microusd: zMicroUsd,
    released_microusd: zMicroUsd,
    /** `false`: the actual cost is not known, and the full reservation is settled (GW-9). */
    certain: z.boolean(),
  }).refine((s) => s.certain || s.released_microusd === "0", "an uncertain settlement releases nothing"),
  "budget.released": z.strictObject({ reservation_id: zId, amount_microusd: zMicroUsd }),
  "budget.reconciled": z.strictObject({ settled_event_id: zId, difference_microusd: zMicroUsdDifference, price_list_version: zText }),
  "candidate.created": z.strictObject({ candidate_sha: zCommit, changed_paths: z.array(zRepoPath) }),
  "check.result": z.strictObject({
    check_id: zId,
    candidate_sha: zCommit,
    result: z.enum(["passed", "failed"]),
    source: z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("check"), exit_code: z.int(), output_hash: zSha256 }),
      z.strictObject({ type: z.literal("person"), decision_id: zId, reason: zText }),
    ]),
  }).refine((c) => c.source.type !== "person" || c.result === "failed", "a decision of a person can only fail a check"),
  "evidence.added": z.strictObject({ evidence: zEvidenceItem }),
  "publication.completed": z.strictObject({ pr_id: zText, branch: zText, candidate_sha: zCommit }),
  "review.comment": z.strictObject({
    comment_id: zId,
    pr_id: zText,
    author: zText,
    author_kind: z.enum(["person", "agent"]),
    commit_sha: zCommit.optional(),
    path: zRepoPath.optional(),
    line: zPositive.optional(),
    text: zText,
  }),
  "revocation.added": z.strictObject({
    revocation_id: zId,
    // Only these effects exist, so a revocation cannot give a permission (POL-17).
    effect: z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("deny"), action: zActionKind, patterns: z.array(zText).min(1) }),
      z.strictObject({ type: z.literal("remove-model"), model: zId }),
      z.strictObject({ type: z.literal("remove-engine"), engine: zId }),
      z.strictObject({ type: z.literal("remove-key"), key_id: zId }),
    ]),
  }),
  outcome: z.strictObject({ outcome: z.enum(["revert", "defect", "incident"]), reference: zText.optional() }),
  "run.finalized": z.strictObject({ end_state: zEndState, digest: zSha256, event_count: zPositive }),
} as const;

export type EventType = keyof typeof PAYLOADS;
export const EVENT_TYPES = Object.keys(PAYLOADS) as EventType[];
export type Payload<T extends EventType> = z.infer<(typeof PAYLOADS)[T]>;

const common = {
  id: zId,
  schema_version: zVersion1,
  ts: zTimestamp,
  type: z.enum(EVENT_TYPES),
  org_id: zId,
  agent_id: zId.optional(),
  caused_by: zId.optional(),
  idempotency_key: zText.optional(),
};

export const zEnvelope = z
  .discriminatedUnion("scope", [
    z.strictObject({ ...common, scope: z.literal("organization"), actor_id: zId.optional() }),
    z.strictObject({ ...common, scope: z.literal("team"), team_id: zId, actor_id: zId.optional() }),
    z.strictObject({
      ...common,
      scope: z.literal("run"),
      team_id: zId,
      actor_id: zId,
      run_id: zId,
      seq: zPositive,
      config_hash: zSha256.optional(),
    }),
  ])
  .refine((e) => e.scope === "run" || e.type === "revocation.added", "only a revocation can be outside a run");
export type Envelope = z.infer<typeof zEnvelope>;
export type RunEnvelope = Extract<Envelope, { scope: "run" }>;

export type EventOf<T extends EventType> = { envelope: Envelope & { type: T }; payload: Payload<T> };
export type HarnessEvent = { [T in EventType]: EventOf<T> }[EventType];
export type RunEvent = HarnessEvent & { envelope: RunEnvelope };

export const zEvent: z.ZodType<HarnessEvent> = z
  .strictObject({ envelope: zEnvelope, payload: z.unknown() })
  .transform((e, ctx): HarnessEvent => {
    const payload = PAYLOADS[e.envelope.type].safeParse(e.payload);
    if (!payload.success) {
      for (const i of payload.error.issues) ctx.addIssue({ code: "custom", message: i.message, path: ["payload", ...i.path] });
      return z.NEVER;
    }
    // The type of the payload follows from the type of the envelope. TypeScript cannot follow this lookup.
    return { envelope: e.envelope, payload: payload.data } as HarnessEvent;
  });

const envelopeVersion = (value: unknown): unknown =>
  typeof value === "object" && value !== null && "envelope" in value &&
  typeof value.envelope === "object" && value.envelope !== null && "schema_version" in value.envelope
    ? value.envelope.schema_version
    : undefined;

export const eventFormat = new VersionedSchema<HarnessEvent>("event", { version: 1, schema: zEvent }, {}, envelopeVersion);

export function isRunEvent(event: HarnessEvent): event is RunEvent {
  return event.envelope.scope === "run";
}

/**
 * The digest of `run.finalized`. Its input is the events as they were stored, not the result of a reader:
 * a new release can change the form in memory, but not the digest (DAT-4).
 */
export function recordDigest(storedEvents: readonly unknown[]): Sha256 {
  return hashData(storedEvents);
}
