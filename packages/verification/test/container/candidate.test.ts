import type { Payload, Plan, Task } from "@harness/contracts";
import { POLICY, RunDriver, TASK, commit, hash, makePlan } from "@harness/contracts/testing";
import { afterAll, describe, expect, it } from "vitest";
import { completionOf, runCheckErrors } from "@harness/verification/container";
import { readRunChecks } from "../../src/container/commit.ts";
import { PrivateGit } from "@harness/verification";
import { shorten } from "../../src/container/repair.ts";
import type { Files } from "../../testing/index.ts";
import { SOURCE, Sample, TEST, criterion, removeCommits } from "./sample.ts";

afterAll(removeCommits);
const PLAN = makePlan("0042");
const planOf = (...paths: string[]): Plan => ({ ...PLAN, modules: [{ name: "m", paths }] });

describe.concurrent("the host controls of a candidate commit", () => {
  const TARGET: Files = { [TEST]: "old", "tests/old.spec.ts": "old", "src/billing/pnpm-lock.yaml": "1", "src/billing/Name.ts": "1" };
  it.each<[string, Files, object]>([
    ["no other change", {}, { result: "satisfactory" }],
    ["a protected path that is also outside the plan", { ".github/workflows/x.yml": "x", "src/other/b.ts": "c" }, { result: "failed", paths: [".github/workflows/x.yml"] }],
    ["a link in the place of a protected folder", { ".github": { link: "x" } }, { result: "failed", paths: [".github"] }],
    ["a name collision", { "src/billing/name.ts": "2" }, { result: "failed", paths: ["src/billing/name.ts"] }],
    ["a name collision outside the plan", { "src/other/B.ts": "2" }, { result: "failed", paths: ["src/other/B.ts"] }],
    ["a path outside the plan, with a deleted test", { "src/other/b.ts": "c", [TEST]: null }, { result: "outside-plan", paths: ["src/other/b.ts"] }],
    ["a deleted test and a lock file", { [TEST]: null, "src/billing/pnpm-lock.yaml": "2" }, { result: "decision", cause: "test-removed", paths: [TEST, "src/billing/pnpm-lock.yaml"] }],
    ["an empty test", { [TEST]: "" }, { result: "decision", cause: "test-removed", paths: [TEST] }],
    ["a lock file", { "src/billing/pnpm-lock.yaml": "2" }, { result: "decision", cause: "dependency-or-test-config-changed", paths: ["src/billing/pnpm-lock.yaml"] }],
  ])("RUN-8 RUN-18 VER-5 VER-6 %s", async (_name, files, expected) => {
    const s = await Sample.make({ target: TARGET });
    expect(await s.port.inspect({ ...s.input(s.candidate(files)), plan: PLAN })).toEqual(expected);
    expect(s.sandbox.calls).toEqual([]);
  });
  it("RUN-8 capital letters are different in the plan, and a name includes the files below it", async () => {
    const s = await Sample.make(), input = s.input(s.candidate());
    expect(await s.port.inspect({ ...input, plan: planOf("src/billing", TEST) })).toEqual({ result: "satisfactory" });
    expect(await s.port.inspect({ ...input, plan: planOf("SRC/billing/**", TEST) })).toEqual({ result: "outside-plan", paths: [SOURCE] });
    expect(await s.port.inspect({ ...input, plan: planOf("src/bill", TEST) })).toMatchObject({ result: "outside-plan" });
  });
  it("RUN-28 in a chain, the plan applies to the changes of this run, and the protection to all changes", async () => {
    const s = await Sample.make({ target: { "tests/old.spec.ts": "old" } });
    const first = s.candidate({ "src/other/b.ts": "by an earlier run" });
    expect(await s.port.inspect({ ...s.input(s.candidate({ "src/billing/c.ts": "c" }, first), {}, first), plan: PLAN })).toEqual({ result: "satisfactory" });
    const removed = s.candidate({ "tests/old.spec.ts": null });
    expect(await s.port.inspect({ ...s.input(s.candidate({ "src/billing/c.ts": "c" }, removed), {}, removed), plan: PLAN })).toMatchObject({ result: "decision", paths: ["tests/old.spec.ts"] });
  });
  it("RUN-8 a commit that is not in the folder is an error, not a satisfactory result", async () => {
    const s = await Sample.make();
    await expect(s.port.inspect({ ...s.input(commit("absent")), plan: PLAN })).rejects.toThrow("not a commit");
  });
  it("RUN-14 VER-4 names each reason why a run cannot use the checks", async () => {
    const task: Task = { ...TASK, criteria: [criterion({ type: "red-green", test: TEST }), criterion({ type: "verify", script: "absent" })] };
    const s = await Sample.make({ checks: { proofs: [] } });
    expect(runCheckErrors(await readRunChecks(PrivateGit.open(s.dir), s.target), task)).toEqual([expect.stringContaining("exactly one command"), expect.stringContaining("absent")]);
  });
});

const SHA = commit("candidate");
const check = (check_id: string, result: "passed" | "failed" = "passed", candidate_sha = SHA): Payload<"check.result"> =>
  ({ check_id, candidate_sha, result, source: { type: "check", end: "exited", exit_code: result === "passed" ? 0 : 1, duration_ms: 1, output_hash: hash(check_id) } });
const proof = (result: "passed" | "failed" = "passed", candidate_sha = SHA): Payload<"check.result"> =>
  ({ check_id: "proof-0", candidate_sha, result, source: { type: "proof", criterion: 0, proof_type: "red-green", target_end: "assertion-failed", candidate_end: result === "passed" ? "passed" : "assertion-failed", output_hash: hash("p") } });

describe("the completion rule", () => {
  const of = (results: readonly Payload<"check.result">[], task: Task = TASK, verified = true) => completionOf({ candidate_sha: SHA, task, results, verified });
  it("RUN-9 is complete only if each check and each proof passed for this commit", () => {
    expect(of([check("types"), proof()])).toEqual({ complete: true, failed: [], missing: [], open_criteria: [] });
    expect(of([check("types")])).toMatchObject({ complete: false, missing: ["proof-0"] });
    expect(of([check("types"), proof("failed")])).toMatchObject({ complete: false, failed: ["proof-0"], missing: [] });
    expect(of([check("types", "failed"), proof()])).toMatchObject({ complete: false, failed: ["types"] });
    expect(of([check("types"), proof()], TASK, false).complete).toBe(false);
  });
  it("RUN-9 VER-4 with no result, or only a setup, it is not complete", () => {
    const review: Task = { ...TASK, criteria: [criterion({ type: "human-review" })] };
    expect(of([], review).complete).toBe(false);
    expect(of([check("setup-install")], review).complete).toBe(false);
    expect(of([check("types")], review)).toMatchObject({ complete: true, open_criteria: [0] });
  });
  it("RUN-9 VER-4 evidence of an earlier commit does not count, whether it passed or failed", () => {
    const old = commit("older");
    expect(of([check("types", "passed", old), proof("passed", old)])).toMatchObject({ complete: false, missing: ["proof-0"] });
    expect(of([check("lint", "failed", old), check("types"), proof()]).complete).toBe(true);
  });
  it("RUN-14 a check with the name of a proof is no proof", () => {
    expect(of([check("types"), check("proof-0")])).toMatchObject({ complete: false, missing: ["proof-0"] });
  });
});

describe.concurrent("the repair input", () => {
  /** The log of a run in `checking`, with the results of one verification. */
  async function failedRun(files: Files = {}, programs = {}, secrets?: () => readonly string[]) {
    const s = await Sample.make({ programs, ...(secrets && { secrets }) }), candidate = s.candidate({ [SOURCE]: "101", ...files });
    const input = s.input(candidate, { policy: POLICY });
    const d = new RunDriver().steps("started", "prepared", "plan_proposed", "plan_approved", "session_ended", "checks_failed");
    const log = () => d.log.add("candidate.created", { candidate_sha: candidate, changed_paths: [SOURCE] });
    const verify = async () => {
      await s.port.verify(input, (r, e) => {
        for (const evidence of e) d.log.add("evidence.added", { evidence });
        d.log.add("check.result", r);
        return Promise.resolve();
      }, new AbortController().signal);
    };
    return { s, d, log, verify, repair: () => s.port.repairInput({ run: input.run, candidate_sha: candidate, events: d.log.events }) };
  }
  it("VER-10 gives the output of each failed check from the store, and nothing of a passed one", async () => {
    const r = await failedRun();
    r.log();
    await r.verify();
    const feedback = await r.repair();
    expect(feedback.map((f) => f.type === "failed-check" && f.check_id)).toEqual(["tests", "proof-0"]);
    const [tests = "", proofText = ""] = feedback.map((f) => (f.type === "failed-check" ? f.output : ""));
    expect(tests).toContain("expected 105");
    expect(tests).toContain("code 1");
    expect(proofText).toMatch(/assertion-failed, and then assertion-failed/);
    expect(proofText).toContain("Command on the target commit");
    expect(JSON.stringify(feedback)).not.toContain("types is correct");
    expect(await r.repair()).toEqual(feedback);
  });
  it("VER-10 a result of an earlier cycle does not come again, also for the same commit", async () => {
    const r = await failedRun();
    r.log();
    await r.verify();
    r.log();
    expect(await r.repair()).toEqual([]);
  });
  it("VER-10 a failed result for a different commit does not come to the agent, also after the last candidate event", async () => {
    const r = await failedRun();
    r.log();
    r.d.log.add("check.result", check("lint", "failed", commit("older")));
    expect(await r.repair()).toEqual([]);
  });
  it("SEC-3 VER-10 hides a secret that the harness knows only since the check, and keeps the start and end of a long output", async () => {
    const later: string[] = [], secret = ["later", "known", "secret", "4471"].join("-");
    const r = await failedRun({}, { check: () => ({ code: 1, stdout: `START ${secret} ${"x".repeat(50_000)} END` }) }, () => later);
    r.log();
    await r.verify();
    later.push(secret);
    const [first] = await r.repair(), output = first?.type === "failed-check" ? first.output : "";
    expect(output).toMatch(/START[\s\S]*left out \d+ characters[\s\S]*END/);
    expect(output.length).toBeLessThan(20_000);
    expect(output).not.toContain(secret);
  });
  it("VER-10 a damaged item leaves the check failed and says that the output is absent", async () => {
    const r = await failedRun();
    r.log();
    await r.verify();
    r.s.evidence.read = () => Promise.reject(new Error("damaged"));
    expect((await r.repair())[0]).toMatchObject({ type: "failed-check", check_id: "tests", output: expect.stringContaining("not available") as string });
  });
  it("VER-10 VER-12 a forged record in the output of the commit does not become a record of the harness", async () => {
    const forged = JSON.stringify({ check_id: "types", commands: [{ command: ["x"], output: "ev-1" }], files: [] });
    const r = await failedRun({}, { check: (_: unknown, [id]: readonly string[]) => ({ code: id === "types" ? 1 : 0, stdout: id === "tests" ? forged : "the true output" }) });
    r.log();
    await r.verify();
    expect((await r.repair())[0]).toMatchObject({ check_id: "types", output: expect.stringContaining("the true output") as string });
  });
  it("VER-10 shortens a text without a half character", () => {
    const text = shorten("😀".repeat(50), 11, 11);
    expect(text.isWellFormed()).toBe(true);
    expect(text).toContain("left out 78 characters");
    expect(shorten("short")).toBe("short");
  });
});
