// @req VER-15, VER-17, VER-18, VER-19
import { z } from "zod";
import { VersionedSchema } from "../formats/version.ts";
import { zCommit, zCount, zId, zText, zTimestamp, zVersion1 } from "./common.ts";

/** Only `passed` is a successful verification. */
export const VERIFY_EXIT = {
  passed: 0, failed: 1, "decision-required": 2, "not-executed": 3, "candidate-checks-passed": 4, incorrect: 64,
} as const;
export type VerifyResult = keyof typeof VERIFY_EXIT;

export const EXECUTION_BASES = ["trusted-commit", "fixture", "isolated-ci"] as const;
export type ExecutionBasis = (typeof EXECUTION_BASES)[number];

/** A condition that needs a decision from a person before the code of the commit operates. */
const zCondition = z.strictObject({
  kind: z.enum([
    "protected-path", "lock-file", "package-manager-config", "test-config", "manifest-script",
    "deleted-test", "empty-test", "name-collision", "no-independent-checks",
  ]),
  path: zText,
  detail: zText,
});
export type Condition = z.infer<typeof zCondition>;

const zCommandResult = z
  .strictObject({
    id: zId,
    type: z.enum(["setup", "check", "verify"]),
    module: zId.optional(),
    run: z.array(z.string()).min(1),
    status: z.enum(["passed", "failed", "timed-out", "not-started", "not-run"]),
    expected_exit: zCount,
    /** Absent if a signal stopped the command or if it did not start. */
    exit: zCount.optional(),
    duration_ms: zCount,
    evidence: z.array(zId),
    detail: zText.optional(),
  })
  .refine((r) => r.status !== "passed" || r.exit === r.expected_exit, "a passed command has the expected exit code");
export type CommandResult = z.infer<typeof zCommandResult>;

const zReport = z.strictObject({
  schema_version: zVersion1,
  run_id: zId,
  commit: zCommit,
  diff_base: zCommit,
  rules_commit: zCommit,
  /** How the two commits were found (VER-20). */
  base_source: zText,
  checks_source: z.enum(["rules-commit", "candidate"]),
  changed_paths: z.array(z.strictObject({ path: zText, change: z.enum(["added", "changed", "deleted"]) })),
  conditions: z.array(zCondition),
  accepted: z.strictObject({ decision_ref: zText, necessary: z.boolean() }).optional(),
  execution: z.strictObject({ environment: z.literal("host"), basis: z.enum(EXECUTION_BASES), path: z.array(zText), variables: z.array(zText) }).optional(),
  commands: z.array(zCommandResult),
  /** `name` is the path of a file that a verify script wrote. */
  evidence: z.array(z.strictObject({ id: zId, name: zText.optional(), origin: z.enum(["harness", "candidate"]), environment: z.enum(["none", "container", "host"]) })),
  limits: z.array(zText).min(1),
  result: z.enum(["passed", "failed", "decision-required", "not-executed", "candidate-checks-passed"]),
  exit_code: zCount,
  started_at: zTimestamp,
  finished_at: zTimestamp,
});
type ReportFacts = Pick<z.infer<typeof zReport>, "conditions" | "accepted" | "execution" | "commands" | "checks_source">;

/** The one rule for the result. A report with a different result is not valid. */
export function verifyResult(r: ReportFacts): Exclude<VerifyResult, "incorrect"> {
  if (r.conditions.length > 0 && r.accepted === undefined) return "decision-required";
  if (r.execution === undefined) return "not-executed";
  // An execution with no check shows nothing, so it is not a success.
  if (!r.commands.some((c) => c.type === "check") || r.commands.some((c) => c.status !== "passed")) return "failed";
  return r.checks_source === "candidate" ? "candidate-checks-passed" : "passed";
}

export const zVerifyReport = zReport.superRefine((r, ctx) => {
  const bad = (message: string) => { ctx.addIssue({ code: "custom", message }); };
  const result = verifyResult(r);
  if (r.result !== result) bad(`the result must be ${result}`);
  if (r.exit_code !== VERIFY_EXIT[r.result]) bad("the exit code does not agree with the result");
  if (r.execution === undefined && r.commands.length > 0) bad("a command operated, but the report states no execution");
  if (result === "decision-required" && r.execution !== undefined) bad("the code operated before a person decided");
  if (r.checks_source === "candidate" && !r.conditions.some((c) => c.kind === "no-independent-checks")) bad("checks of the commit itself are a condition");
});
export type VerifyReport = z.infer<typeof zVerifyReport>;
export const verifyReportFormat = new VersionedSchema<VerifyReport>("verify report", { version: 1, schema: zVerifyReport });
