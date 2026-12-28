// @req EVT-2, EVT-7, EVT-10, ORG-1, RUN-21, RUN-35, POL-17, GW-9, VER-12, GIT-3
import { z } from "zod";
import { isHostPattern } from "../formats/hosts.ts";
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
import { zAppliedWaiver } from "./organization.ts";
import { zPolicySnapshot, zTier } from "./policy.ts";
import { redGreenProves, taskHash, zTask, zTestEnd } from "./task.ts";

const planRef = { plan_id: zId, plan_hash: zSha256 };
const settlement = { reservation_id: zId, price_list_version: zText };

/** `reasoning` is a part of `output`, for information. It has no price of its own. */
export const zTokenUse = z
  .strictObject({ fresh: zCount, "cache-write": zCount, "cache-read": zCount, output: zCount, reasoning: zCount.optional() })
  .refine((u) => (u.reasoning ?? 0) <= u.output, "reasoning is a part of output");
export type TokenUse = z.infer<typeof zTokenUse>;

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

/** M2 calculates no level. M3 adds `confirmed` with a new event version (DAT-4). */
export const zRunAssurance = z.strictObject({ status: z.literal("not-calculated") });
export type RunAssurance = z.infer<typeof zRunAssurance>;

/** The person who ended the PR, and its head commit then. A different commit shows that a person added one. */
const zPrEnd = z.strictObject({ by: zText, by_kind: z.enum(["person", "agent"]), head_commit: zCommit });

export const zSecretScan = z
  .strictObject({
    phase: z.enum(["start", "publication"]),
    commit_sha: zCommit,
    scanner: z.strictObject({ name: zText, version: zText, hash: zSha256 }),
    result: z.enum(["clean", "found", "error"]),
    /** Never the value of a secret. */
    findings: z.array(z.strictObject({ rule: zText, path: zRepoPath, line: zPositive, fingerprint: zText, permitted: z.boolean() })),
  })
  .refine((s) => s.result === "error" || (s.result === "clean") === s.findings.every((f) => f.permitted), "clean means that each finding is permitted");

/** Why a command ended, seen from outside the container (VER-12). */
export const zCommandEnd = z.enum(["exited", "timed-out", "memory-limit", "container-lost", "not-started"]);
export type CommandEnd = z.infer<typeof zCommandEnd>;

const zCheckSource = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("check"), end: zCommandEnd, exit_code: z.int().optional(), duration_ms: zCount, output_hash: zSha256 })
    .refine((c) => (c.exit_code !== undefined) === (c.end === "exited"), "exactly a command that exited has an exit code"),
  z.strictObject({
    type: z.literal("proof"),
    /** The position of the criterion in the task, as in the evidence item. */
    criterion: zCount,
    proof_type: z.enum(["red-green", "test"]),
    candidate_end: zTestEnd,
    target_end: zTestEnd.optional(),
    output_hash: zSha256,
  }).refine((p) => (p.target_end !== undefined) === (p.proof_type === "red-green"), "exactly a red-green proof has a result on the target commit"),
  z.strictObject({ type: z.literal("person"), decision_id: zId, reason: zText }),
]);

export const zCheckResult = z
  .strictObject({ check_id: zId, candidate_sha: zCommit, result: z.enum(["passed", "failed"]), source: zCheckSource })
  .superRefine((c, ctx) => {
    const { check_id: id, source: s } = c;
    const refuse = (message: string) => { ctx.addIssue({ code: "custom", message }); };
    if (s.type === "person") {
      if (c.result !== "failed") refuse("a decision of a person can only fail a check");
      if (id !== `decision-${s.decision_id}`) refuse("the ID must be decision- and the ID of the decision");
    } else if (s.type === "proof") {
      if (id !== `proof-${s.criterion}`) refuse("the ID must be proof- and the number of the criterion");
      const proved = s.target_end === undefined ? s.candidate_end === "passed" : redGreenProves(s.target_end, s.candidate_end);
      if (proved !== (c.result === "passed")) refuse("the result does not agree with the ends of the test");
    } else {
      if (/^(?:proof|decision)-/.test(id)) refuse("this prefix is for a proof or a decision");
      if (c.result === "passed" && s.end !== "exited") refuse("a command that did not exit cannot pass");
    }
  });

/** The largest explanation in the log. The runtime cuts a longer text and says so. */
export const MAX_EXPLANATION = 20_000;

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
      pr_end: zPrEnd.optional(),
    })
      .refine((s) => (s.limit !== undefined) === (s.cause === "limit_reached"), "exactly limit_reached names a limit")
      .refine((s) => (s.pr_end !== undefined) === (s.cause === "pr_merged" || s.cause === "pr_closed"), "exactly the end of a PR has pr_end"),
  ]),
  /** The full snapshot. After a crash, the run uses it and not the files (POL-15). */
  "policy.recorded": z.strictObject({ policy: zPolicySnapshot }),
  "secret.scan": zSecretScan,
  "config.recorded": z
    .strictObject({ identity: zConfigIdentity, config_hash: zSha256, assurance: zRunAssurance })
    .refine((p) => p.config_hash === configHash(p.identity), "config_hash is not the hash of the identity"),
  "plan.proposed": z
    .strictObject({ plan: zPlan, plan_hash: zSha256 })
    .refine((p) => p.plan_hash === planHash(p.plan), "plan_hash is not the hash of the plan"),
  "plan.revision_requested": z.strictObject({ ...planRef, comment: zText }),
  "plan.approved": z.strictObject({ ...planRef, waiver: zAppliedWaiver.optional() }),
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
    z.strictObject({
      event: z.literal("started"), phase: zPhase, session_id: zText,
      /** The volume was absent at a recovery: the work after the last candidate commit is lost. */
      volume: z.literal("remade").optional(),
    }),
    z.strictObject({ event: z.literal("ended"), phase: zPhase, session_id: zText, result: z.enum(["completed", "stopped", "error"]),
      /** The last message of the agent, about the full change. Only text of the agent: it shows nothing (RUN-10). */
      explanation: zText.max(MAX_EXPLANATION).optional(),
    }).refine((e) => e.explanation === undefined || (e.result === "completed" && e.phase !== "planning"), "only a completed session that can change files has an explanation"),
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
      z.strictObject({ decision_id: zId, kind: z.literal("permission"), result: z.enum(["allow", "deny", "expired"]), reason: zText.optional(), waiver: zAppliedWaiver.optional() }),
      z.strictObject({ decision_id: zId, kind: z.literal("verification"), result: z.enum(["allow", "deny", "expired"]), reason: zText.optional(), waiver: zAppliedWaiver.optional() }),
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
    .refine((r) => r.kind === "question" || r.waiver === undefined || r.result === "allow", "only an allow can depend on a waiver")
    .refine((r) => r.kind !== "question" || (r.answer !== undefined) === (r.result === "answered"), "exactly an answered question has an answer")
    .refine((r) => r.kind !== "question" || r.task === undefined || r.result === "answered", "an expired question cannot change the task")
    .refine((r) => r.kind !== "question" || r.task_hash === (r.task && taskHash(r.task)), "task_hash is not the hash of the task"),
  "model.call": z.strictObject({
    call_id: zId,
    reservation_id: zId,
    model_alias: zId,
    model_snapshot: zText.optional(),
    result: z.enum(["completed", "failed", "interrupted"]),
    /** Absent if the use is not known. Zero would be a false statement. The three kinds of input do not overlap. */
    usage: zTokenUse.optional(),
    price_list_version: zText,
    /** The limits of the reservation. With the use and the price list, a person can calculate the cost again. */
    max_input_tokens: zCount,
    max_output_tokens: zPositive,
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
  "check.result": zCheckResult,
  "evidence.added": z.strictObject({ evidence: zEvidenceItem }),
  "publication.completed": z.strictObject({ pr_id: zText, branch: zText, candidate_sha: zCommit }),
  "review.comment": z.strictObject({
    comment_id: zId,
    pr_id: zText,
    author: zText,
    /** The account ID. The name can change, and a different account can get the old name (GIT-4). */
    author_id: zText,
    author_kind: z.enum(["person", "agent"]),
    /** An edit gives a new event with the same `comment_id`. */
    updated_at: zTimestamp,
    /** The account ID of the last editor, if the Git host gives it. */
    edited_by: zText.optional(),
    commit_sha: zCommit.optional(),
    path: zRepoPath.optional(),
    line: zPositive.optional(),
    text: zText,
  }),
  "revocation.added": z.strictObject({
    revocation_id: zId,
    // Only these effects exist, so a revocation cannot give a permission (POL-17).
    effect: z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("deny"), action: zActionKind, patterns: z.array(zText).min(1) })
        .refine((e) => e.action !== "net.fetch" || e.patterns.every(isHostPattern), "a host pattern is a full name, or `*.` and a name"),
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
