// @req ENG-10, ENG-11, CTX-1, RUN-13
// PROVISIONAL. The engine experiment between M1 and M2 examines these interfaces with Claude Code and Codex.
import type { Phase } from "../schemas/common.ts";
import type { Action, DecisionValue } from "../schemas/action.ts";
import type { ContextManifest } from "../schemas/manifest.ts";
import type { Plan } from "../schemas/plan.ts";
import type { RunAssurance } from "../schemas/events.ts";
import type { CompiledPolicy } from "../schemas/policy.ts";
import type { Task } from "../schemas/task.ts";
import type { AskPerson, ToolPort } from "../ports/tools.ts";
import type { EngineCapabilities } from "./capabilities.ts";

export interface RunIdentity {
  readonly org_id: string;
  readonly team_id: string;
  readonly actor_id: string;
  readonly agent_id: string;
  readonly run_id: string;
  readonly repository: string;
  readonly parent_run_id?: string;
  readonly target_commit: string;
  readonly start_commit: string;
}

export interface GateDecision {
  readonly decision: DecisionValue;
  readonly rule_id: string;
}

export interface RunContext {
  readonly run: RunIdentity;
  /** `planning` gives read-only permissions (RUN-3). */
  readonly phase: Phase;
  readonly policy: CompiledPolicy;
  readonly assurance: RunAssurance;
  /** The path of the worktree in the sandbox. */
  readonly workspace: string;
  readonly gate: (action: Action) => Promise<GateDecision>;
  /** The four tools in the container, for an engine that operates in the process of the harness. It asks `gate` first. */
  readonly tools: ToolPort;
  readonly ask: AskPerson;
  readonly gateway: { readonly baseUrl: string; readonly runKey: string };
}

export type Feedback =
  | { readonly type: "failed-check"; readonly check_id: string; readonly candidate_sha: string; readonly output: string }
  | { readonly type: "verification-denied"; readonly reason: string }
  | { readonly type: "plan-comment"; readonly plan_id: string; readonly text: string }
  | { readonly type: "review-comment"; readonly comment_id: string; readonly text: string };

export interface ContextItemText {
  /** The same as `content_hash` in the manifest. */
  readonly content_hash: string;
  readonly text: string;
}

/** One transfer to the engine. */
export interface Delivery {
  readonly phase: Phase;
  readonly reason: "start" | "revision" | "repair" | "recovery";
  readonly task: Task;
  /** The approved plan, or the plan to revise. */
  readonly plan?: Plan;
  /** Data only. It cannot change a rule (SEC-3). */
  readonly feedback: readonly Feedback[];
  readonly manifest: ContextManifest;
  readonly items: readonly ContextItemText[];
}

export type EngineEvent =
  | { readonly type: "session"; readonly session_id: string }
  | { readonly type: "action"; readonly digest: string; readonly result: "completed" | "failed"; readonly duration_ms: number }
  | { readonly type: "usage"; readonly input_tokens: number; readonly output_tokens: number; readonly model_snapshot?: string }
  | { readonly type: "message"; readonly text: string }
  | { readonly type: "result"; readonly result: "completed" | "stopped" | "error"; readonly detail?: string };

export type StopReason = "stop-command" | "limit" | "revoked" | "wait" | "error";

export interface EngineSession {
  /** The session ID is the first event, and the result is the last event. */
  readonly events: AsyncIterable<EngineEvent>;
  stop(reason: StopReason): Promise<void>;
}

/** The engine configuration in a temporary folder. Only the adapter knows its contents. */
export interface PreparedEngine {
  readonly adapterId: string;
  readonly phase: Phase;
  readonly configDirectory: string;
}

export interface EngineAdapter {
  readonly id: string;
  /** What the adapter states. Only a contract test makes a capability count (ASR-9). */
  capabilities(policy: CompiledPolicy): EngineCapabilities;
  /** One time for each session, so the permissions agree with the phase. */
  prepare(context: RunContext): Promise<PreparedEngine>;
  start(engine: PreparedEngine, delivery: Delivery): EngineSession;
  /** Only if `capabilities.resume` is verified. */
  resume(engine: PreparedEngine, sessionId: string, delivery: Delivery): EngineSession;
}

/**
 * How the runtime continues a phase after a crash or a wait. It resumes a session only if the engine can and the
 * session state exists. If not, it starts a session with a delivery from the event log: a run never needs the engine state.
 */
export function recoveryMethod(capabilities: EngineCapabilities, sessionStateExists: boolean): "resume" | "start" {
  return capabilities.resume && sessionStateExists ? "resume" : "start";
}

/** The errors in a delivery: its parts must agree with the phase and with the manifest. */
export function deliveryErrors(d: Delivery): string[] {
  const errors: string[] = [];
  if (d.manifest.phase !== d.phase) errors.push("the manifest is for a different phase");
  if (d.phase !== "planning" && d.plan === undefined) errors.push("the approved plan is necessary");
  if (d.reason === "revision" && (d.phase !== "planning" || d.plan === undefined)) errors.push("a revision needs the planning phase and a plan");
  if (d.reason === "repair" && (d.phase !== "repairing" || d.feedback.length === 0)) errors.push("a repair needs the repairing phase and feedback");
  const listed = d.manifest.items.map((i) => i.content_hash);
  const given = d.items.map((i) => i.content_hash);
  if (listed.length !== given.length || listed.some((h, i) => h !== given[i])) errors.push("the text does not agree with the manifest");
  return errors;
}
