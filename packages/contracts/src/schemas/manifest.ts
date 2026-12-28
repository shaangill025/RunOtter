// @req CTX-1, CTX-2
import { z } from "zod";
import { type Sha256, hashData } from "../formats/canonical.ts";
import { VersionedSchema } from "../formats/version.ts";
import { zCommit, zCount, zId, zPhase, zPositive, zSha256, zText, zVersion1 } from "./common.ts";

export const zContextItem = z.strictObject({
  source: zText,
  revision: zCommit,
  lines: z.tuple([zPositive, zPositive]).refine(([a, b]) => a <= b, "the first line is after the last line").optional(),
  source_hash: zSha256,
  content_hash: zSha256,
  reason: zText,
  tokens: zCount,
});

export const zContextManifest = z
  .strictObject({
    schema_version: zVersion1,
    phase: zPhase,
    base_sha: zCommit,
    candidate_sha: zCommit.optional(),
    previous_manifest_hash: zSha256.optional(),
    strategy: z.strictObject({ id: zId, version: zText, settings_hash: zSha256 }),
    tokenizer: zText,
    token_count: z.enum(["exact", "estimate"]),
    optional_budget_tokens: zCount,
    items: z.array(zContextItem),
  })
  .refine((m) => m.phase !== "repairing" || m.candidate_sha !== undefined, "a repair has a candidate commit");
export type ContextManifest = z.infer<typeof zContextManifest>;
export const manifestFormat = new VersionedSchema<ContextManifest>("context manifest", { version: 1, schema: zContextManifest });

export function manifestHash(manifest: ContextManifest): Sha256 {
  return hashData(manifest);
}

/** The position of the first manifest that does not name the manifest before it, or -1. */
export function brokenLink(manifests: readonly ContextManifest[]): number {
  let previous: Sha256 | undefined;
  for (const [i, m] of manifests.entries()) {
    if (m.previous_manifest_hash !== previous) return i;
    previous = manifestHash(m);
  }
  return -1;
}
