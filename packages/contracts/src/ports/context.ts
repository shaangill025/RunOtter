// @req CTX-1, CTX-4, CTX-8
import type { ContextItemText, Delivery, Feedback, RunIdentity } from "../engine/adapter.ts";
import type { Phase } from "../schemas/common.ts";
import type { RunEvent } from "../schemas/events.ts";
import type { ContextManifest } from "../schemas/manifest.ts";
import type { Plan } from "../schemas/plan.ts";
import type { PolicySnapshot } from "../schemas/policy.ts";
import type { Task } from "../schemas/task.ts";

export interface ContextInput {
  readonly run: RunIdentity;
  readonly phase: Phase;
  readonly reason: Delivery["reason"];
  /** The newest one (RUN-24). */
  readonly task: Task;
  /** The approved plan, or the plan to revise. */
  readonly plan?: Plan;
  readonly feedback: readonly Feedback[];
  /** All events of the run. After a stop, the context comes from these only: answers, actions, candidate, earlier manifests. */
  readonly events: readonly RunEvent[];
  /** For the exclusions of POL-22 and the model alias. */
  readonly policy: PolicySnapshot;
  /** The instruction files come from the target commit, not from the worktree. */
  readonly git_folder: string;
  /** From `org.yaml` (CTX-8). */
  readonly organization_repository?: string;
}

export interface ContextPort {
  /** `items` agrees with the manifest (`deliveryErrors`). It rejects if the organization repository cannot be read. */
  build(input: ContextInput, signal: AbortSignal): Promise<{ manifest: ContextManifest; items: readonly ContextItemText[] }>;
}
