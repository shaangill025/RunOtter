// @req RUN-9, RUN-10, RUN-36, GIT-1, GIT-2, GIT-4
import type { RunIdentity } from "../engine/adapter.ts";
import type { Sha256 } from "../formats/canonical.ts";
import type { MicroUsd } from "../formats/money.ts";
import type { PublicationHistory } from "../run/rebuild.ts";
import type { Payload, RunAssurance } from "../schemas/events.ts";
import type { EvidenceItem } from "../schemas/evidence.ts";
import type { GitHostEntry } from "../schemas/organization.ts";
import type { Plan } from "../schemas/plan.ts";
import type { Task } from "../schemas/task.ts";
import type { PullRequest, ReviewComment } from "./git-host.ts";

export interface PublicationInput {
  readonly run: RunIdentity;
  readonly git_folder: string;
  /** From `org.yaml`, never from the worktree. */
  readonly git_host: GitHostEntry;
  readonly branch: string;
  readonly target_branch: string;
  readonly candidate_sha: string;
  /** `undefined`: the branch must not exist. */
  readonly expected_remote_sha: string | undefined;
  readonly task: Task;
  readonly policy_hash: Sha256;
  readonly cost: MicroUsd;
  readonly results: readonly Payload<"check.result">[];
  readonly evidence: readonly EvidenceItem[];
  /** The criteria with the proof `human-review`. The PR must not state that they are shown. */
  readonly open_criteria: readonly number[];
  readonly unanswered_questions: readonly string[];
  /** Text of the agent. It is only data, and it shows nothing. If it is absent, the PR says so. */
  readonly explanation: string | undefined;
  /** The approved plan. */
  readonly plan: Plan;
  readonly changed_paths: readonly string[];
  readonly history: PublicationHistory;
  /** The result of `verify`. The PR names them. */
  readonly masked_paths: readonly string[];
  readonly assurance: RunAssurance;
  readonly idempotency_key: string;
}

export type PublicationRefusal =
  | "branch-moved" // a person or a program changed the remote branch: nothing is overwritten
  | "pull-request-ended" | "idempotency-conflict" | "unavailable" | "aborted";

export interface PullRequestFacts {
  readonly pr: PullRequest;
  readonly comments: readonly ReviewComment[];
}

export interface PublicationPort {
  /** Reads the remote branch and the PR first, so it can be repeated after a crash. */
  publish(input: PublicationInput, signal: AbortSignal): Promise<{ ok: true; pr_id: string; branch: string } | { ok: false; reason: PublicationRefusal }>;
  /**
   * Facts only: it writes no event. `own_objects` has the IDs that the harness made, for the kind of an author.
   * `undefined`: the PR does not exist. It rejects if the Git host does not answer.
   */
  readPullRequest(input: { readonly git_host: GitHostEntry; readonly pr_id: string; readonly own_objects: readonly string[] }): Promise<PullRequestFacts | undefined>;
}
