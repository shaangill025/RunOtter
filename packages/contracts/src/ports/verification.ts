// @req VER-1, VER-5, VER-10, VER-12, RUN-8, RUN-9, RUN-14, RUN-18
import type { Feedback, RunIdentity } from "../engine/adapter.ts";
import type { Payload, RunEvent } from "../schemas/events.ts";
import type { EvidenceItem } from "../schemas/evidence.ts";
import type { Plan } from "../schemas/plan.ts";
import type { PolicySnapshot, Revocation } from "../schemas/policy.ts";
import type { Task } from "../schemas/task.ts";

export interface CandidateInput {
  readonly run: RunIdentity;
  readonly candidate_sha: string;
  readonly git_folder: string;
}

export interface VerificationInput extends CandidateInput {
  readonly task: Task;
  readonly policy: PolicySnapshot;
  readonly revocations: readonly Revocation[];
  /** Not masked here: a person said that the finding is a false alarm. */
  readonly permitted_findings: readonly string[];
  /** The check IDs that the log contains already for this candidate and this cycle. They do not operate again. */
  readonly done: ReadonlySet<string>;
}

/** The first condition that applies, in this order: failed, outside-plan, decision. */
export type Inspection =
  | { readonly result: "satisfactory" }
  /** A protected path or a collision of names. The run fails with no repair. */
  | { readonly result: "failed"; readonly paths: readonly string[] }
  | { readonly result: "outside-plan"; readonly paths: readonly string[] }
  | { readonly result: "decision"; readonly cause: "test-removed" | "dependency-or-test-config-changed"; readonly paths: readonly string[] };

export type RecordResult = (result: Payload<"check.result">, evidence: readonly EvidenceItem[]) => Promise<void>;

export interface VerificationPort {
  /** Executes no code of the commit. */
  inspect(input: CandidateInput & { readonly plan: Plan }): Promise<Inspection>;
  /**
   * Gives each result to `record` when it exists, one after the other, and waits for it. If `record` rejects, the
   * verification stops. A check that the signal stopped has no result.
   * `masked_paths` depends only on the commit and the input. If `done` has all IDs, no container starts.
   */
  verify(input: VerificationInput, record: RecordResult, signal: AbortSignal): Promise<{ readonly complete: boolean; readonly masked_paths: readonly string[] }>;
  /** From the events and the evidence store only, so the result is the same after a crash. */
  repairInput(input: { readonly run: RunIdentity; readonly candidate_sha: string; readonly events: readonly RunEvent[] }): Promise<readonly Feedback[]>;
}
