import { type CandidateKind, runSuite, verificationSuite } from "@harness/contracts/testing";
import { afterAll, expect, it } from "vitest";
import type { Files } from "../../testing/index.ts";
import { SOURCE, Sample, TEST, removeCommits } from "./sample.ts";

const CHANGES: Record<CandidateKind, Files> = {
  good: {},
  failing: { [SOURCE]: "101" },
  protected: { ".harness/policy.yaml": "tier: 0" },
  outside: { "src/other/b.ts": "changed" },
  "test-removed": { [TEST]: null },
  "lock-file": { "src/billing/pnpm-lock.yaml": "changed" },
  "all-conditions": { ".harness/policy.yaml": "tier: 0", "src/other/b.ts": "changed", [TEST]: null },
};

afterAll(removeCommits);

it.concurrent.each(verificationSuite.cases.map((c) => [c.name, c] as const))("the real verification: %s", async (_name, c) => {
  const results = await runSuite({ port: "verification", cases: [c] }, async () => {
    const s = await Sample.make({ target: { [TEST]: "an older test" } });
    const id = (command: readonly string[]) => (command[0] === "check" ? command[1] ?? "" : command[0] === "vitest" ? "proof-0" : undefined);
    const executed: string[] = [];
    let before: (id: string) => void = () => undefined;
    s.sandbox.before = (command) => {
      const i = id(command);
      if (i === undefined) return;
      before(i);
      executed.push(i);
    };
    return {
      port: s.port, executed: () => executed, beforeCheck: (f) => { before = f; },
      candidate: (kind) => {
        const { git_folder, candidate_sha, run } = s.input(s.candidate(CHANGES[kind]));
        return Promise.resolve({ git_folder, candidate_sha, run });
      },
    };
  });
  expect(results).toEqual([{ name: c.name, passed: true }]);
});
