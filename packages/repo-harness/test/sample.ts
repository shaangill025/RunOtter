import { join } from "node:path";
import { stringify } from "yaml";
import type { VerifyReport } from "@harness/contracts";
import { FileEvidenceStore } from "@harness/verification";
import { type Files, SampleRepo, tempFolder } from "@harness/verification/testing";
import { type VerifyArguments, verifyCommit } from "../src/index.ts";

export type Yaml = Record<string, unknown>;
export const sh = (script: string) => ["/bin/sh", "-c", script];
export const check = (id: string, script = "exit 0", over: Yaml = {}) => ({ id, run: sh(script), exit: 0, seconds: 20, ...over });
export const checksYaml = (over: Yaml = {}) => stringify({ schema_version: 1, test_files: ["**/*.test.ts"], checks: [check("root")], ...over });
export const CHECKS = ".harness/checks.yaml";

export interface Sample { repo: SampleRepo; base: string; commit: string; evidence: string }
/** A repository with a base that has `checks`, and a commit with `change`. */
export function sample(checks: Yaml | null, change: Files = { "src/a.ts": "2" }, start: Files = {}): Sample {
  const repo = new SampleRepo();
  const base = repo.commit({ "src/a.ts": "1", ...(checks === null ? {} : { [CHECKS]: checksYaml(checks) }), ...start });
  return { repo, base, commit: repo.commit(change), evidence: join(tempFolder(), "evidence") };
}
export const args = (s: Sample, over: Partial<VerifyArguments> = {}): VerifyArguments => ({ repository: s.repo.dir, commit: s.commit, base: s.base, evidence: s.evidence, ...over });
export const onHost = (s: Sample, over: Partial<VerifyArguments> = {}) => args(s, { executeOnHost: s.commit, basis: "fixture", ...over });
export const accept = (s: Sample) => ({ accept: s.commit, decisionRef: "review 7" });
export const verify = async (a: VerifyArguments, env: NodeJS.ProcessEnv = {}): Promise<VerifyReport> => (await verifyCommit(a, env)).report;
export const statusOf = (r: VerifyReport) => r.commands.map((c) => [c.id, c.status]);
export async function output(s: Sample, r: VerifyReport, id: string): Promise<string> {
  const ref = r.commands.find((c) => c.id === id)?.evidence[0] ?? "";
  return Buffer.from((await new FileEvidenceStore(s.evidence).read("local", r.run_id, ref)) ?? []).toString();
}
