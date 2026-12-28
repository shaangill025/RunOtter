// @req EVAL-9
import { z } from "zod";
import { type Sha256, hashData } from "../formats/canonical.ts";
import { zMicroUsd } from "../formats/money.ts";
import { zCommit, zCount, zId, zPositive, zSha256, zText, zVersion1 } from "./common.ts";

/** What was planned for a run. The execution record (EVT-10) shows what occurred. */
export const zConfigIdentity = z.strictObject({
  schema_version: zVersion1,
  engine: z.strictObject({ id: zId, version: zText, adapter_version: zText }),
  /** `unknown` is a fact to record, not an empty value: such a run cannot have the level A3. */
  model: z.discriminatedUnion("snapshot", [
    z.strictObject({ snapshot: z.literal("exact"), id: zText }),
    z.strictObject({ snapshot: z.literal("unknown"), alias: zText }),
  ]),
  prompt_hash: zSha256,
  first_manifest_hash: zSha256,
  context_strategy: z.strictObject({ id: zId, version: zText }),
  skills: z.record(zText, zSha256),
  tools: z.record(zText, zText),
  policy_hash: zSha256,
  budget: z.strictObject({
    steps: zPositive, cost_microusd: zMicroUsd, minutes: zPositive, tool_seconds: zPositive,
    repair_cycles: zCount, plan_revisions: zCount, questions: zCount,
  }),
  /** Absent if the run has no harness sandbox (level A0). */
  sandbox_image_digest: zSha256.optional(),
  verifier_version: zText,
  repository_commit: zCommit,
});
export type ConfigIdentity = z.infer<typeof zConfigIdentity>;

export function configHash(identity: ConfigIdentity): Sha256 {
  return hashData(identity);
}
