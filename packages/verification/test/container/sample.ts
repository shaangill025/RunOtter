import { join } from "node:path";
import type { ChecksFile, EvidenceItem, Payload, Task, VerificationInput } from "@harness/contracts";
import { FakeEvidenceStore, POLICY, TASK, makePolicy, makeRunIdentity } from "@harness/contracts/testing";
import { GitReader } from "@harness/verification";
import { ContainerVerification, type ContainerVerificationOptions } from "@harness/verification/container";
import { type Files, SampleRepo, tempFolder } from "../../testing/index.ts";
import { type Box, type Outcome, type Program, ScriptedSandbox, contentOf } from "./sandbox.ts";

export const TEST = "tests/invoice-total.spec.ts";
export const SOURCE = "src/billing/total.ts";
export const never = (): AbortSignal => new AbortController().signal;
export const criterion = (proof: Task["criteria"][number]["proof"]): Task["criteria"][number] => ({ text: "The total is correct.", proof });

/** The checks of the target commit. `check <id>` is a program of the test. JSON is also YAML. */
export const checksOf = (over: Partial<ChecksFile> = {}): string => JSON.stringify({
  schema_version: 2, env: [], test_files: ["tests/**"], setup: [],
  checks: ["types", "tests"].map((id) => ({ id, run: ["check", id], exit: 0, seconds: 60 })),
  proofs: [{ id: "unit", run: ["vitest", "run", "--reporter=json", "--outputFile=/dev/stdout"], report: "vitest-json", seconds: 60 }],
  verify: [], ...over,
});

interface Test {
  readonly name: string;
  readonly status: string;
  readonly messages?: readonly string[];
}
/** A report in the form of vitest 5.1.2, with the text that vitest writes after it. */
export function reportOf(file: string, tests: readonly Test[], message = "", status = tests.length > 0 && tests.every((t) => t.status === "passed") ? "passed" : "failed"): string {
  const assertionResults = tests.map((t) => ({ ancestorTitles: [], fullName: t.name, title: t.name, status: t.status, duration: 1, failureMessages: t.messages ?? [] }));
  return `${JSON.stringify({ numTotalTestSuites: 1, success: status === "passed", testResults: [{ assertionResults, message, name: file, status }] })}\nJSON report written to /dev/stdout\n`;
}
export const RED = ["AssertionError: expected 100 to be 105\n    at tests/x.ts:1:1"];
/** The test of the samples: it passes if the source file contains the text of the test file. */
export const runTest = (box: Box, file: string): Outcome => {
  const passes = contentOf(box, SOURCE) === contentOf(box, file);
  return { code: passes ? 0 : 1, stdout: reportOf(file, [passes ? { name: "total", status: "passed" } : { name: "total", status: "failed", messages: RED }]) };
};
export const PROGRAMS: Record<string, Program> = {
  check: (box, [id]) => (id === "tests" && contentOf(box, SOURCE) !== "105" ? { code: 1, stdout: "expected 105\n" } : { stdout: `${id} is correct\n` }),
  vitest: (box, args) => runTest(box, args.at(-1) ?? ""),
};

export interface SampleOptions {
  readonly checks?: Partial<ChecksFile>;
  /** More files of the target commit. */
  readonly target?: Files;
  readonly programs?: Record<string, Program>;
  readonly secrets?: ContainerVerificationOptions["secrets"];
}
export class Sample {
  readonly repo = new SampleRepo();
  readonly target: string;
  readonly sandbox: ScriptedSandbox;
  readonly evidence = new FakeEvidenceStore();
  readonly port: ContainerVerification;
  readonly results: Payload<"check.result">[] = [];
  readonly items: EvidenceItem[] = [];
  readonly record = (r: Payload<"check.result">, e: readonly EvidenceItem[]): Promise<void> => {
    this.results.push(r);
    this.items.push(...e);
    return Promise.resolve();
  };

  constructor({ checks, target, programs, secrets }: SampleOptions = {}) {
    this.target = this.repo.commit({ ".harness/checks.yaml": checksOf(checks), [SOURCE]: "100", "src/other/b.ts": "b", ...target });
    this.sandbox = new ScriptedSandbox({ ...PROGRAMS, ...programs });
    this.port = new ContainerVerification({ sandbox: this.sandbox, evidence: this.evidence, ...(secrets && { secrets }) });
  }
  /** A commit after the target commit that repairs the bug, with these other changes. */
  candidate(files: Files = {}): string {
    this.repo.git("checkout", "-q", "--detach", this.target);
    return this.repo.commit({ [SOURCE]: "105", [TEST]: "105", ...files });
  }
  async input(candidate_sha: string, over: Partial<VerificationInput> = {}, start = this.target): Promise<VerificationInput> {
    const git_folder = join(tempFolder(), "git"), reader = await GitReader.open(this.repo.dir, git_folder);
    for (const c of new Set([this.target, start, candidate_sha])) await reader.requireFiles(c);
    reader.close();
    return {
      git_folder, candidate_sha, run: makeRunIdentity({ target_commit: this.target, start_commit: start }), task: TASK, policy: POLICY, revocations: [], permitted_findings: [], done: new Set(), ...over,
    };
  }
  async verify(candidate = this.candidate(), over: Partial<VerificationInput> = {}, signal: AbortSignal = never()) {
    return this.port.verify(await this.input(candidate, over), this.record, signal);
  }
  get summary(): Record<string, string> {
    return Object.fromEntries(this.results.map((r) => [r.check_id, r.result]));
  }
  result(id: string): Payload<"check.result"> {
    const [r, second] = this.results.filter((x) => x.check_id === id);
    if (r === undefined || second !== undefined) throw new Error(`${id} does not have exactly one result`);
    return r;
  }
  /** The text of all evidence. */
  async allEvidence(): Promise<string> {
    const all = await Promise.all(this.items.map((i) => this.evidence.read(i.org_id, i.run_id ?? "", i.id)));
    return all.map((b) => Buffer.from(b ?? []).toString("utf8")).join("\n---\n");
  }
}
export const withHosts = (hosts: readonly string[], check_hosts: readonly string[] = []) => makePolicy({ network: { hosts: [...hosts], check_hosts: [...check_hosts] } });
