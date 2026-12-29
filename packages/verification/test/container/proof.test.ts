import type { Task, TestEnd } from "@harness/contracts";
import { TASK } from "@harness/contracts/testing";
import { afterAll, describe, expect, it } from "vitest";
import { RED, SOURCE, Sample, TEST, criterion, removeCommits, reportOf, runTest } from "./sample.ts";
import { type Box, type Outcome, contentOf, put } from "./sandbox.ts";

afterAll(removeCommits);
const withProof = (...proofs: Task["criteria"][number]["proof"][]): Task => ({ ...TASK, criteria: proofs.map(criterion) });
const DIRECT = withProof({ type: "test", test: TEST });
const DONE = { done: new Set(["types", "tests"]) };
const isTarget = (box: Box) => contentOf(box, SOURCE) === "100";
const FILE = `/workspace/${TEST}`;

const ENDS: Record<TestEnd, Outcome> = {
  passed: { stdout: reportOf(FILE, [{ name: "total", status: "passed" }]) },
  "assertion-failed": { code: 1, stdout: reportOf(FILE, [{ name: "total", status: "failed", messages: RED }]) },
  "import-error": { code: 1, stdout: reportOf(FILE, [], "Cannot find module './x.ts' imported from y") },
  "build-error": { code: 1, stdout: reportOf(FILE, [], "Transform failed with 1 error:\n[PARSE_ERROR] x") },
  "other-error": { code: 1, stdout: reportOf(FILE, [{ name: "total", status: "failed", messages: ["TypeError: x is not a function"] }]) },
};
const names = Object.keys(ENDS) as TestEnd[];

describe.concurrent("the red-green proof", () => {
  it.each(names.flatMap((t) => names.map((c) => [t, c] as const)))("RUN-14 %s on the target commit and %s on the candidate commit", async (target, candidate) => {
    const s = await Sample.make({ programs: { vitest: (box) => ENDS[isTarget(box) ? target : candidate] } });
    await s.verify(s.candidate(), DONE);
    expect(s.result("proof-0")).toMatchObject({
      result: target === "assertion-failed" && candidate === "passed" ? "passed" : "failed",
      source: { type: "proof", criterion: 0, proof_type: "red-green", target_end: target, candidate_end: candidate },
    });
  });
  it("RUN-14 gives the target commit only the test file of the candidate, and each side a new container", async () => {
    const s = await Sample.make({ target: { [TEST]: "old" } });
    await s.verify(s.candidate({ "src/billing/new.ts": "n" }), DONE);
    expect(s.sandbox.boxes.map((b) => [contentOf(b, SOURCE), contentOf(b, TEST), b.files.has("src/billing/new.ts")])).toEqual([["100", "105", false], ["105", "105", true]]);
    expect(s.sandbox.commands).toEqual([0, 1].map((n) => `exec ${n} vitest run --reporter=json --outputFile=/dev/stdout ${FILE}`));
    expect(s.result("proof-0").result).toBe("passed");
  });
  it("RUN-14 VER-12 a proof never uses a file that a check, a script or a different proof changed", async () => {
    const spoil = (box: Box) => { put(box, SOURCE, "105"); put(box, TEST, "105"); };
    const s = await Sample.make({
      checks: { verify: [{ id: "e2e", run: ["node"], script: "e2e.mjs", seconds: 1 }] }, target: { ".harness/verify/e2e.mjs": "x" },
      programs: { check: (box) => { spoil(box); return {}; }, node: (box) => { spoil(box); return {}; }, vitest: (box, args) => { const r = runTest(box, args.at(-1) ?? ""); spoil(box); return r; } },
    });
    await s.verify(s.candidate({ [SOURCE]: "wrong" }), { task: withProof({ type: "red-green", test: TEST }, { type: "test", test: TEST }) });
    expect(s.summary).toEqual({ types: "passed", tests: "passed", "verify-e2e": "passed", "proof-0": "failed", "proof-1": "failed" });
  });
  it("RUN-14 a setup that changes the test file gives no proof, and the test does not start", async () => {
    const s = await Sample.make({ checks: { setup: [{ id: "install", run: ["install"], seconds: 1 }] }, programs: { install: (box) => { if (isTarget(box)) put(box, TEST, "changed"); return {}; } } });
    await s.verify(s.candidate(), { done: new Set([...DONE.done, "setup-install"]) });
    expect(s.result("proof-0")).toMatchObject({ result: "failed", source: { target_end: "other-error", candidate_end: "passed" } });
    expect(s.sandbox.commands.filter((c) => c.includes("vitest"))).toHaveLength(1);
    expect(await s.allEvidence()).toContain("changed the file of the test");
  });
  it("RUN-14 VER-12 a process that the setup left cannot change the test file after its examination", async () => {
    const s = await Sample.make({ checks: { setup: [{ id: "install", run: ["install"], seconds: 1 }] }, programs: { install: (box) => { box.background.push(() => { put(box, SOURCE, "105"); }); return {}; } } });
    await s.verify(s.candidate({ [SOURCE]: "wrong" }), { task: DIRECT });
    expect(s.result("proof-0").result).toBe("failed");
  });
  it("RUN-14 the test that was red must be the test that is green", async () => {
    const s = await Sample.make({ programs: { vitest: (box) => (isTarget(box) ? ENDS["assertion-failed"] : { stdout: reportOf(FILE, [{ name: "a different test", status: "passed" }, { name: "total", status: "skipped" }], "", "passed") }) } });
    await s.verify(s.candidate(), DONE);
    expect(s.result("proof-0")).toMatchObject({ result: "failed", source: { target_end: "assertion-failed", candidate_end: "other-error" } });
    expect(await s.allEvidence()).toContain(String.raw`did not pass here: \"total\"`);
  });
  it.each([["an absent file", null], ["a link", { link: "/etc/passwd" }]])("RUN-14 %s in the place of the test gives a failed proof and starts no container", async (_name, content) => {
    const s = await Sample.make({ target: { [TEST]: "105" } });
    await s.verify(s.candidate({ [TEST]: content }), DONE);
    expect(s.result("proof-0")).toMatchObject({ result: "failed", source: { target_end: "other-error", candidate_end: "other-error" } });
    expect(s.sandbox.boxes).toEqual([]);
  });
  it("RUN-14 VER-12 output above the limit gives no proof, also if a correct report is in it", async () => {
    const s = await Sample.make({ programs: { vitest: (box, a) => { const r = runTest(box, a.at(-1) ?? ""); return { ...r, stdout: `${String(r.stdout)}${"x".repeat(5 * 1024 * 1024)}` }; } } });
    await s.verify(s.candidate(), DONE);
    expect(s.result("proof-0").result).toBe("failed");
  });
  it.each(["timed-out", "memory-limit", "container-lost"] as const)("RUN-14 VER-12 a test that ends with %s gives no proof, also with a correct report", async (end) => {
    const s = await Sample.make({ programs: { vitest: (box, a) => ({ ...runTest(box, a.at(-1) ?? ""), end }) } });
    await s.verify(s.candidate(), { ...DONE, task: DIRECT });
    expect(s.result("proof-0")).toMatchObject({ result: "failed", source: { proof_type: "test", candidate_end: "other-error" } });
  });
  it("RUN-14 VER-12 a target test that does not end by itself is not red, also with a report of an assertion", async () => {
    const s = await Sample.make({ programs: { vitest: (box) => (isTarget(box) ? { ...ENDS["assertion-failed"], end: "timed-out" } : ENDS.passed) } });
    await s.verify(s.candidate(), DONE);
    expect(s.result("proof-0")).toMatchObject({ result: "failed", source: { target_end: "other-error", candidate_end: "passed" } });
  });
  it("RUN-14 limit: a commit that writes a false report and stops with the correct codes gives a passed proof with the origin candidate", async () => {
    const s = await Sample.make({ programs: { vitest: (box) => (isTarget(box) ? ENDS["assertion-failed"] : ENDS.passed) } });
    await s.verify(s.candidate({ [SOURCE]: "wrong" }), DONE);
    expect(s.result("proof-0").result).toBe("passed");
    expect(new Set(s.items.map((i) => i.origin))).toEqual(new Set(["candidate"]));
  });
  it("RUN-14 VER-4 a proof of the type test needs one side, and a review by a person needs none", async () => {
    const s = await Sample.make();
    await s.verify(s.candidate(), { ...DONE, task: withProof({ type: "human-review" }, { type: "test", test: TEST }) });
    expect(s.results.map((r) => [r.check_id, r.result])).toEqual([["proof-1", "passed"]]);
    expect(s.result("proof-1").source).not.toHaveProperty("target_end");
    expect(s.items.every((i) => i.criterion === 1)).toBe(true);
    expect(s.sandbox.boxes).toHaveLength(1);
  });
  it("RUN-14 RUN-9 a proof of the type test is refused if a test of the file has no result", async () => {
    for (const status of ["skipped", "todo"]) {
      const s = await Sample.make({ programs: { vitest: () => ({ stdout: reportOf(FILE, [{ name: "trivial", status: "passed" }, { name: "total\nx", status }], "", "passed") }) } });
      await s.verify(s.candidate(), { ...DONE, task: DIRECT });
      expect(s.result("proof-0")).toMatchObject({ result: "failed", source: { candidate_end: "other-error" } });
      expect(await s.allEvidence()).toContain(String.raw`these tests of the file have no result: \"total\\nx\"`);
    }
  });
  it("RUN-14 a red-green proof knows its test, so a different test with no result is only named in the record", async () => {
    const s = await Sample.make({ programs: { vitest: (box) => {
      const r = isTarget(box) ? { name: "total", status: "failed", messages: RED } : { name: "total", status: "passed" };
      return { code: isTarget(box) ? 1 : 0, stdout: reportOf(FILE, [r, { name: "only on Windows", status: "skipped" }], "", isTarget(box) ? "failed" : "passed") };
    } } });
    await s.verify(s.candidate(), DONE);
    expect(s.result("proof-0").result).toBe("passed");
    expect(await s.allEvidence()).toContain(String.raw`these tests of the file have no result: \"only on Windows\"`);
  });
  it("RUN-14 a setup that removes an empty test file gives no proof", async () => {
    const s = await Sample.make({ checks: { setup: [{ id: "install", run: ["install"], seconds: 1 }] }, programs: { install: (box) => { box.files.delete(TEST); return {}; }, vitest: () => ENDS.passed } });
    await s.verify(s.candidate({ [TEST]: "" }), { done: new Set([...DONE.done, "setup-install"]), task: DIRECT });
    expect(s.result("proof-0").result).toBe("failed");
    expect(s.sandbox.commands.filter((c) => c.includes("vitest"))).toEqual([]);
  });
  it("SEC-3 hides a secret in the name of a test before the name becomes one line", async () => {
    const secret = ["first line", "second \"line\" 5531"].join("\n");
    const s = await Sample.make({ secrets: () => [secret], programs: { vitest: () => ({ code: 1, stdout: reportOf(FILE, [{ name: `a ${secret}`, status: "failed", messages: ["TypeError"] }]) }) } });
    await s.verify(s.candidate(), { ...DONE, task: DIRECT });
    const record = s.items.find((i) => i.media_type.includes("runotter"));
    const text = Buffer.from((record && (await s.evidence.read(record.org_id, "0042", record.id))) ?? []).toString("utf8");
    expect(text).toContain("no test failed because of an assertion");
    expect(text).not.toContain("5531");
  });
  it("RUN-13 a stop between the two sides gives the proof no result", async () => {
    const s = await Sample.make(), stop = new AbortController();
    s.sandbox.before = (_, box) => { if (box.number === 1) stop.abort(); };
    expect(await s.verify(s.candidate(), DONE, stop.signal)).toMatchObject({ complete: false });
    expect(s.results).toEqual([]);
    expect(await s.sandbox.list()).toEqual([]);
  });
});
