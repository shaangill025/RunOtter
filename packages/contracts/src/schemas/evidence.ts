// @req VER-4, VER-13, ORG-1
import { z } from "zod";
import { zCommit, zCount, zId, zSha256, zText, zTimestamp, zVersion1 } from "./common.ts";

export const zEvidenceItem = z
  .strictObject({
  schema_version: zVersion1,
  id: zId,
  org_id: zId,
  scope: z.literal("run"),
  team_id: zId,
  run_id: zId,
  candidate_sha: zCommit,
  /** The hash of the bytes, and the name of the file in the evidence store (VER-7). */
  content_hash: zSha256,
  size_bytes: zCount,
  media_type: zText,
  /**
   * `harness`: no code of the candidate commit operated in the process and the container that made the result.
   * `candidate`: all other cases, for example a unit test that imports the changed code.
   */
  origin: z.enum(["harness", "candidate"]),
  /** Where the code of the candidate commit operated. `none`: it did not operate, for example for the diff guard. */
  environment: z.enum(["none", "container", "host"]),
  /** The position of the acceptance criterion in the task, if this item is a proof. */
  criterion: zCount.optional(),
  created_at: zTimestamp,
})
  .refine((e) => e.environment !== "none" || e.origin === "harness", "with no candidate code, the origin is harness")
  // Code on the host can change each process and file of the user, so nothing after it is independent (VER-13).
  .refine((e) => e.environment !== "host" || e.origin === "candidate", "an execution on the host always has the origin candidate");
export type EvidenceItem = z.infer<typeof zEvidenceItem>;

/** Evidence for a different candidate commit does not show anything about this commit. */
export function isStale(item: EvidenceItem, candidateSha: string): boolean {
  return item.candidate_sha !== candidateSha;
}
