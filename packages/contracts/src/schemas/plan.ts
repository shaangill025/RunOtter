// @req RUN-31
import { z } from "zod";
import { type Sha256, hashData } from "../formats/canonical.ts";
import { VersionedSchema } from "../formats/version.ts";
import { zId, zPathPattern, zPositive, zSha256, zText, zVersion1 } from "./common.ts";

export const zPlan = z.strictObject({
  schema_version: zVersion1,
  id: zId,
  run_id: zId,
  /** The version of the plan in its run. `schema_version` is the version of the format. */
  version: zPositive,
  task_hash: zSha256,
  /** The problem and the intended outcome. */
  summary: zText,
  steps: z.array(zText).min(1),
  modules: z.array(z.strictObject({ name: zText, paths: z.array(zPathPattern).min(1) })).min(1),
  /** Both can be empty. They inform the person: they give no permission and are no limit. A question that blocks uses RUN-23. */
  assumptions: z.array(zText),
  non_goals: z.array(zText),
});
export type Plan = z.infer<typeof zPlan>;
export const planFormat = new VersionedSchema<Plan>("plan", { version: 1, schema: zPlan });

export function planHash(plan: Plan): Sha256 {
  return hashData(plan);
}
