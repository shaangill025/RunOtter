import { type Feedback, type Inspection, type Payload, type RunEvent, type VerificationPort } from "../../src/index.ts";
import { hash, makeEvidence } from "../samples.ts";
import { CANDIDATE_KINDS, type CandidateKind, type VerificationSubject, candidateOf } from "../suites/verification.ts";

const INSPECTIONS: Record<CandidateKind, Inspection> = {
  good: { result: "satisfactory" },
  failing: { result: "satisfactory" },
  protected: { result: "failed", paths: [".harness/policy.yaml"] },
  outside: { result: "outside-plan", paths: ["src/other/b.ts"] },
  "test-removed": { result: "decision", cause: "test-removed", paths: ["tests/old.spec.ts"] },
  "lock-file": { result: "decision", cause: "dependency-or-test-config-changed", paths: ["pnpm-lock.yaml"] },
  "all-conditions": { result: "failed", paths: [".harness/policy.yaml"] },
};
const isResult = (e: RunEvent): e is Extract<RunEvent, { envelope: { type: "check.result" } }> => e.envelope.type === "check.result";
const isAnswer = (e: RunEvent): e is Extract<RunEvent, { envelope: { type: "decision.resolved" } }> => e.envelope.type === "decision.resolved";

/** Executes nothing. The commit decides each result. */
export class FakeVerification implements VerificationPort {
  /** The checks that operated. */
  readonly executed: string[] = [];
  /** Called before each check, for example to stop the signal at this point. */
  onCheck: (id: string) => void = () => undefined;

  #kind(sha: string): CandidateKind {
    const kind = CANDIDATE_KINDS.find((k) => candidateOf(k) === sha);
    if (kind === undefined) throw new Error("the commit does not exist");
    return kind;
  }

  async inspect(input: Parameters<VerificationPort["inspect"]>[0]): Promise<Inspection> {
    await Promise.resolve();
    return INSPECTIONS[this.#kind(input.candidate_sha)];
  }

  async verify(input: Parameters<VerificationPort["verify"]>[0], record: Parameters<VerificationPort["verify"]>[1], signal: AbortSignal): ReturnType<VerificationPort["verify"]> {
    const { candidate_sha, done } = input;
    const masked_paths = [".env"];
    const passed = this.#kind(candidate_sha) !== "failing";
    const check = (check_id: string, ok: boolean): Payload<"check.result"> =>
      ({ check_id, candidate_sha, result: ok ? "passed" : "failed", source: { type: "check", end: "exited", exit_code: ok ? 0 : 1, duration_ms: 1, output_hash: hash(check_id) } });
    const proof: Payload<"check.result"> = {
      check_id: "proof-0", candidate_sha, result: passed ? "passed" : "failed",
      source: { type: "proof", criterion: 0, proof_type: "red-green", target_end: "assertion-failed", candidate_end: passed ? "passed" : "assertion-failed", output_hash: hash("proof-0") },
    };
    for (const result of [check("types", true), check("tests", passed), proof]) {
      if (done.has(result.check_id)) continue;
      this.onCheck(result.check_id);
      if (signal.aborted) return { complete: false, masked_paths };
      this.executed.push(result.check_id);
      await record(result, [makeEvidence(input.run.run_id, { id: `ev-${result.check_id}`, candidate_sha })]);
    }
    return { complete: true, masked_paths };
  }

  repairInput({ candidate_sha, events }: Parameters<VerificationPort["repairInput"]>[0]): Promise<readonly Feedback[]> {
    // Only the current cycle: a repair can give the same commit again.
    const start = events.findLastIndex((e) => e.envelope.type === "candidate.created");
    const now = events.slice(start + 1);
    const reasons = new Map(now.filter(isAnswer).map((e) => [e.payload.decision_id, "reason" in e.payload ? e.payload.reason : undefined]));
    return Promise.resolve(now.filter(isResult).filter((e) => e.payload.result === "failed" && e.payload.candidate_sha === candidate_sha).map(({ payload: { check_id, source } }): Feedback =>
      source.type === "person" ? { type: "verification-denied", reason: reasons.get(source.decision_id) ?? source.reason } : { type: "failed-check", check_id, candidate_sha, output: `output of ${check_id}` }));
  }
}

export function makeFakeVerification(): VerificationSubject {
  const port = new FakeVerification();
  return {
    port,
    candidate: (kind) => Promise.resolve({ git_folder: "/fake/git", candidate_sha: candidateOf(kind) }),
    executed: () => [...port.executed],
    beforeCheck: (f) => { port.onCheck = f; },
  };
}
