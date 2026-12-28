// @req REPO-2, REPO-3, REPO-7, REPO-12
import { z } from "zod";
import { VersionedSchema } from "../formats/version.ts";
import { zId, zPathPattern, zRepoPath, zVersion1 } from "./common.ts";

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

export const zChecksFile = z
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
  .superRefine((f, ctx) => {
    const seen = new Set<string>();
    const all = [...f.setup, ...f.checks, ...f.verify, ...f.modules.flatMap((m) => [...m.checks, ...m.verify])];
    for (const { id } of all) {
      if (seen.has(id)) ctx.addIssue({ code: "custom", message: `the ID ${id} is used two times` });
      seen.add(id);
    }
    const names = f.modules.map((m) => m.name);
    if (new Set(names).size < names.length) ctx.addIssue({ code: "custom", path: ["modules"], message: "a module name is used two times" });
  });
export type ChecksFile = z.infer<typeof zChecksFile>;
export type Check = z.infer<typeof zCheck>;
export type SetupCommand = z.infer<typeof zSetup>;
export type VerifyScript = z.infer<typeof zVerifyScript>;
export const checksFormat = new VersionedSchema<ChecksFile>("checks", { version: 1, schema: zChecksFile });
