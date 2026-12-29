// @req RUN-9, RUN-14, VER-4, VER-18
import { type Payload, type Task, proofCheckId } from "@harness/contracts";

export interface Completion {
  /** Each check passed, and each criterion has its proof. A criterion for a review by a person stays open. */
  readonly complete: boolean;
  readonly failed: readonly string[];
  /** Proofs with no result for this commit. */
  readonly missing: readonly string[];
  /** The criteria that only a person can examine. The PR must name them. They do not count as shown. */
  readonly open_criteria: readonly number[];
}

/**
 * The rule of RUN-9. `results` are the results of the current cycle. One for a different commit has no effect, also if it
 * failed. `verified` is `complete` of `VerificationPort.verify`: without it, a check with no result would not be visible.
 * There is no input for a message of the agent.
 */
export function completionOf(input: { readonly candidate_sha: string; readonly task: Task; readonly results: readonly Payload<"check.result">[]; readonly verified: boolean }): Completion {
  const own = input.results.filter((r) => r.candidate_sha === input.candidate_sha);
  const failed = own.filter((r) => r.result === "failed").map((r) => r.check_id);
  const shown = (criterion: number): boolean => {
    const proof = input.task.criteria[criterion]?.proof;
    if (proof === undefined) return false;
    return own.some(({ check_id, result, source }) => result === "passed" && check_id === proofCheckId(proof, criterion) &&
      (proof.type === "verify" ? source.type === "check" : source.type === "proof" && source.proof_type === proof.type));
  };
  const criteria = input.task.criteria.map((c, n) => ({ n, id: proofCheckId(c.proof, n) }));
  const missing = [...new Set(criteria.flatMap(({ n, id }) => (id === undefined || shown(n) || failed.includes(id) ? [] : [id])))];
  const hasCheck = own.some((r) => r.source.type === "check" && r.result === "passed" && !/^(?:setup|verify)-/.test(r.check_id));
  return {
    complete: input.verified && hasCheck && failed.length === 0 && missing.length === 0,
    failed, missing, open_criteria: criteria.filter((c) => c.id === undefined).map((c) => c.n),
  };
}
