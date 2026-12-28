// @req RUN-1, RUN-14
import { z } from "zod";
import { type Sha256, hashData } from "../formats/canonical.ts";
import { VersionedSchema } from "../formats/version.ts";
import { zId, zRepoPath, zText, zVersion1 } from "./common.ts";

export const zProof = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("red-green"), test: zRepoPath }),
  z.strictObject({ type: z.literal("test"), test: zRepoPath }),
  z.strictObject({ type: z.literal("verify"), script: zId }),
  z.strictObject({ type: z.literal("human-review") }),
]);
export type Proof = z.infer<typeof zProof>;

export const zCategory = z.enum(["bug repair", "feature", "refactor", "dependency update", "documentation"]);
export type Category = z.infer<typeof zCategory>;

export const zTask = z.strictObject({
  schema_version: zVersion1,
  goal: zText,
  category: zCategory,
  criteria: z.array(z.strictObject({ text: zText, proof: zProof })).min(1),
});
export type Task = z.infer<typeof zTask>;
export const taskFormat = new VersionedSchema<Task>("task", { version: 1, schema: zTask });

/**
 * The proof type that a tool proposes to the person. It is never added without the person:
 * a criterion with no proof is refused (RUN-1).
 */
export function proposedProof(category: Category): Proof["type"] {
  return category === "bug repair" ? "red-green" : "test";
}

export function taskHash(task: Task): Sha256 {
  return hashData(task);
}

/** How a test ended. `red` needs an assertion: a build or import error does not show the bug. */
export const zTestEnd = z.enum(["passed", "assertion-failed", "build-error", "import-error", "other-error"]);
export type TestEnd = z.infer<typeof zTestEnd>;

export function redGreenProves(onTarget: TestEnd, onCandidate: TestEnd): boolean {
  return onTarget === "assertion-failed" && onCandidate === "passed";
}
