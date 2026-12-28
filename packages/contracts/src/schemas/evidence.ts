// @req VER-4, ORG-1
import { z } from "zod";
import { zCommit, zCount, zId, zSha256, zText, zTimestamp, zVersion1 } from "./common.ts";

export const zEvidenceItem = z.strictObject({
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
  /** The position of the acceptance criterion in the task, if this item is a proof. */
  criterion: zCount.optional(),
  created_at: zTimestamp,
});
export type EvidenceItem = z.infer<typeof zEvidenceItem>;

/** Evidence for a different candidate commit does not show anything about this commit. */
export function isStale(item: EvidenceItem, candidateSha: string): boolean {
  return item.candidate_sha !== candidateSha;
}
