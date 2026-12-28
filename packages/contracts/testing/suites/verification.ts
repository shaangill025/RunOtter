import assert from "node:assert/strict";
import { type EvidenceItem, type Payload, type VerificationInput, type VerificationPort, zCheckResult } from "../../src/index.ts";
import { type ContractSuite, contractCase } from "../contract.ts";
import { RunDriver } from "../run-driver.ts";
import { POLICY, TASK, commit, hash, makePlan, makeRunIdentity } from "../samples.ts";

/** `all-conditions` has a protected path, a path outside the plan, and a removed test. */
export const CANDIDATE_KINDS = ["good", "failing", "protected", "outside", "test-removed", "lock-file", "all-conditions"] as const;
export type CandidateKind = (typeof CANDIDATE_KINDS)[number];
/** The commits of the fake. A real implementation makes real commits. */
export const candidateOf = (kind: CandidateKind): string => commit(`candidate-${kind}`);

/** The target commit has the checks `types` and `tests`, and `TASK` has the red-green proof 0. In `failing`, `tests` and the proof fail. */
export interface VerificationSubject {
  readonly port: VerificationPort;
  readonly candidate: (kind: CandidateKind) => Promise<{ git_folder: string; candidate_sha: string; run?: VerificationInput["run"] }>;
  /** The IDs of the checks that operated, in their order. */
  readonly executed: () => readonly string[];
  readonly beforeCheck: (f: (id: string) => void) => void;
}

const never = () => new AbortController().signal;
async function inputOf(s: VerificationSubject, kind: CandidateKind, over: Partial<VerificationInput> = {}): Promise<VerificationInput> {
  return { run: makeRunIdentity(), ...(await s.candidate(kind)), task: TASK, policy: POLICY, revocations: [], permitted_findings: [], done: new Set(), ...over };
}
function recorder() {
  const results: Payload<"check.result">[] = [];
  const evidence: EvidenceItem[] = [];
  return { results, evidence, record: (r: Payload<"check.result">, e: readonly EvidenceItem[]) => { results.push(r); evidence.push(...e); return Promise.resolve(); } };
}

export const verificationSuite: ContractSuite<VerificationSubject> = {
  port: "verification",
  cases: [
    contractCase("RUN-8 RUN-18 VER-6 the inspection gives the first condition that applies, and executes nothing", async (s) => {
      const inspect = async (kind: CandidateKind) => s.port.inspect({ ...(await inputOf(s, kind)), plan: makePlan("0042") });
      assert.deepEqual(await inspect("good"), { result: "satisfactory" });
      for (const [kind, result] of [["protected", "failed"], ["outside", "outside-plan"], ["test-removed", "decision"], ["lock-file", "decision"], ["all-conditions", "failed"]] as const) {
        const r = await inspect(kind);
        assert.equal(r.result, result, kind);
        assert.ok(r.paths.length > 0, kind);
      }
      const causes = [];
      for (const kind of ["test-removed", "lock-file"] as const) { const r = await inspect(kind); causes.push(r.result === "decision" ? r.cause : ""); }
      assert.deepEqual(causes, ["test-removed", "dependency-or-test-config-changed"]);
      assert.deepEqual(s.executed(), []);
    }),
    contractCase("VER-12 RUN-14 gives each check and each proof one time, for the candidate commit, with the origin candidate", async (s) => {
      const input = await inputOf(s, "good");
      const { results, evidence, record } = recorder();
      assert.equal((await s.port.verify(input, record, never())).complete, true);
      assert.deepEqual(results.map((r) => [r.check_id, r.result]).sort(), [["proof-0", "passed"], ["tests", "passed"], ["types", "passed"]]);
      for (const r of results) assert.ok(zCheckResult.safeParse(r).success && r.candidate_sha === input.candidate_sha);
      for (const e of evidence) assert.deepEqual([e.origin, e.environment, e.candidate_sha], ["candidate", "container", input.candidate_sha]);
    }),
    contractCase("VER-18 a failed check does not hide the results of the others", async (s) => {
      const { results, record } = recorder();
      assert.equal((await s.port.verify(await inputOf(s, "failing"), record, never())).complete, true);
      assert.deepEqual(results.map((r) => [r.check_id, r.result]).sort(), [["proof-0", "failed"], ["tests", "failed"], ["types", "passed"]]);
    }),
    contractCase("RUN-36 continues after a crash: a check with a result does not operate again", async (s) => {
      const { results, record } = recorder();
      const first = await s.port.verify(await inputOf(s, "good", { done: new Set(["types"]) }), record, never());
      assert.deepEqual(results.map((r) => r.check_id).sort(), ["proof-0", "tests"]);
      assert.ok(!s.executed().includes("types"));
      const before = s.executed().length;
      const second = await s.port.verify(await inputOf(s, "good", { done: new Set(["types", "tests", "proof-0"]) }), record, never());
      assert.deepEqual(second, { complete: true, masked_paths: first.masked_paths });
      assert.equal(s.executed().length, before);
    }),
    contractCase("RUN-13 POL-17 after an abort, the verification is not complete, and the stopped check has no result", async (s) => {
      const stop = new AbortController();
      s.beforeCheck((id) => { if (id === "tests") stop.abort(); });
      const { results, record } = recorder();
      assert.equal((await s.port.verify(await inputOf(s, "good"), record, stop.signal)).complete, false);
      assert.ok(!results.some((r) => r.check_id === "tests"));
    }),
    contractCase("EVT-8 waits for each record, and stops if one is refused", async (s) => {
      let open = 0;
      const seen: string[] = [];
      const slow = async (r: Payload<"check.result">) => {
        assert.equal(++open, 1, "two records at the same time");
        await new Promise((done) => setTimeout(done, 1));
        open--;
        seen.push(r.check_id);
        if (seen.length === 2) throw new Error("the log refused the event");
      };
      await assert.rejects(s.port.verify(await inputOf(s, "good"), slow, never()), /refused/);
      assert.equal(seen.length, 2);
    }),
    contractCase("VER-10 the repair gets only the failed checks of this commit, and the reason of a denial", async (s) => {
      const { candidate_sha, run } = await inputOf(s, "failing");
      const d = new RunDriver().steps("started", "prepared", "plan_proposed", "plan_approved", "session_ended", "checks_failed");
      const result = (check_id: string, passed: boolean): Payload<"check.result"> =>
        ({ check_id, candidate_sha, result: passed ? "passed" : "failed", source: { type: "check", end: "exited", exit_code: passed ? 0 : 1, duration_ms: 1, output_hash: hash(check_id) } });
      d.log.add("candidate.created", { candidate_sha, changed_paths: ["src/billing/total.ts"] }).add("run.state", { from: "repairing", to: "checking", cause: "session_ended" });
      d.log.add("check.result", result("types", true)).add("check.result", result("tests", false));
      const feedback = await s.port.repairInput({ run, candidate_sha, events: d.log.events });
      assert.deepEqual(feedback.map((f) => (f.type === "failed-check" ? [f.check_id, f.candidate_sha] : [f.type])), [["tests", candidate_sha]]);
      assert.deepEqual(await s.port.repairInput({ run, candidate_sha, events: structuredClone(d.log.events) }), feedback);
      const denied = new RunDriver().steps("started", "prepared", "plan_proposed", "plan_approved", "session_ended").ask("verification").answer("deny").step("checks_failed");
      const reasons = await s.port.repairInput({ run, candidate_sha: denied.candidate, events: denied.log.events });
      assert.deepEqual(reasons, [{ type: "verification-denied", reason: "The test does not show the bug." }]);
    }),
  ],
};
