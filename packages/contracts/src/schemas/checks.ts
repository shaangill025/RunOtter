// @req REPO-2, REPO-3, REPO-7, REPO-12, RUN-14
import { z } from "zod";
import { VersionedSchema } from "../formats/version.ts";
import { zId, zPathPattern, zRepoPath, zVersion1, zVersion2 } from "./common.ts";

/** The harness sets these variables. A file cannot name them (REPO-12). */
export const RESERVED_VARIABLES: readonly string[] = ["PATH", "HOME", "TMPDIR", "HARNESS_EVIDENCE_DIR"];

/** The first word is the program. No shell reads the words. */
const zCommand = z
  .array(z.string().refine((w) => !w.includes("\0"), "a word cannot contain NUL"))
  .refine((words) => words[0] !== undefined && words[0] !== "", "the first word must name a program");
const zSeconds = z.int().positive().max(86_400);
const zVariable = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .refine((v) => !RESERVED_VARIABLES.includes(v.toUpperCase()), "the harness sets this variable");

const zSetup = z.strictObject({ id: zId, run: zCommand, seconds: zSeconds });
const zCheck = z.strictObject({ id: zId, run: zCommand, exit: z.int().min(0).max(255), seconds: zSeconds });
/** `script` is a path in `.harness/verify/`. The harness adds its full path to `run`. */
const zVerifyScript = z.strictObject({ id: zId, run: zCommand, script: zRepoPath, seconds: zSeconds });
const zModule = z.strictObject({
  name: zId,
  paths: z.array(zPathPattern).min(1),
  checks: z.array(zCheck).default([]),
  verify: z.array(zVerifyScript).default([]),
});

/** Starts one test file for a proof. The harness adds the path of the file to `run`. */
const zProofCommand = z.strictObject({ id: zId, run: zCommand, seconds: zSeconds, report: z.enum(["vitest-json"]) });

/** Version 1 was released with M1. It must not change (DAT-4). */
const zChecksFileV1 = z
  .strictObject({
    schema_version: zVersion1,
    env: z.array(zVariable).default([]),
    test_files: z.array(zPathPattern).min(1),
    setup: z.array(zSetup).default([]),
    /** One or more, so that each commit has a check that applies. */
    checks: z.array(zCheck).min(1),
    verify: z.array(zVerifyScript).default([]),
    modules: z.array(zModule).default([]),
  })
  .superRefine((f, ctx) => { examineIds(f, [], ctx); });

type Ids = readonly { id: string }[];
interface FileIds {
  readonly setup: Ids;
  readonly checks: Ids;
  readonly verify: Ids;
  readonly modules: readonly { name: string; checks: Ids; verify: Ids }[];
}
function examineIds(f: FileIds, proofs: Ids, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  const all = [...f.setup, ...f.checks, ...f.verify, ...proofs, ...f.modules.flatMap((m) => [...m.checks, ...m.verify])];
  for (const { id } of all) {
    if (seen.has(id)) ctx.addIssue({ code: "custom", message: `the ID ${id} is used two times` });
    seen.add(id);
  }
  const names = f.modules.map((m) => m.name);
  if (new Set(names).size < names.length) ctx.addIssue({ code: "custom", path: ["modules"], message: "a module name is used two times" });
  }

/** The harness uses these prefixes for its own results in a run (`check.result`). */
export const RESERVED_CHECK_PREFIXES: readonly string[] = ["proof-", "setup-", "verify-", "decision-"];

/** The IDs of checks that look like a result of the harness. A run refuses such a file, also with version 1. */
export function reservedCheckIds(f: Pick<FileIds, "checks" | "modules">): string[] {
  return [...f.checks, ...f.modules.flatMap((m) => m.checks)].map((c) => c.id).filter((id) => RESERVED_CHECK_PREFIXES.some((p) => id.startsWith(p)));
}

export const zChecksFile = z
  .strictObject({ ...zChecksFileV1.shape, schema_version: zVersion2, proofs: z.array(zProofCommand).default([]) })
  .superRefine((f, ctx) => {
    examineIds(f, f.proofs, ctx);
    for (const id of reservedCheckIds(f)) ctx.addIssue({ code: "custom", path: ["checks"], message: `the ID ${id} has a prefix of the harness` });
  });
export type ChecksFile = z.infer<typeof zChecksFile>;
export type Check = z.infer<typeof zCheck>;
export type SetupCommand = z.infer<typeof zSetup>;
export type ProofCommand = z.infer<typeof zProofCommand>;
export type VerifyScript = z.infer<typeof zVerifyScript>;
export const checksFormat = new VersionedSchema<ChecksFile>(
  "checks",
  { version: 2, schema: zChecksFile },
  // The rule for the prefixes is not applied: a file with version 1 stays valid. `reservedCheckIds` finds them for a run.
  { 1: (v) => ({ ...zChecksFileV1.parse(v), schema_version: 2, proofs: [] }) },
);
