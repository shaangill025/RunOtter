// @req VER-4, VER-7, VER-11
import type { EvidenceItem } from "../schemas/evidence.ts";

export type EvidenceMeta = Omit<EvidenceItem, "schema_version" | "content_hash" | "size_bytes">;

/**
 * Keeps each file under the hash of its content. The caller hides secrets before `put` (VER-11).
 * Each read names the organization and the run.
 */
export interface EvidencePort {
  /** The store calculates the hash and the size. It does not accept them from the caller. */
  put(meta: EvidenceMeta, content: Uint8Array): Promise<{ ok: true; item: EvidenceItem } | { ok: false; reason: "invalid" | "duplicate-id" }>;
  list(orgId: string, runId: string): Promise<readonly EvidenceItem[]>;
  read(orgId: string, runId: string, evidenceId: string): Promise<Uint8Array | undefined>;
  /** Removes the items that were made before this time, and the files that no item uses. Gives the number of items. */
  removeBefore(orgId: string, time: string): Promise<number>;
}
