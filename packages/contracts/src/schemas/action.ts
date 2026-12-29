// @req POL-2, POL-13, POL-20
import { z } from "zod";
import { type Sha256, hashData } from "../formats/canonical.ts";
import { ROOT_FOLDER, zRepoPath, zSha256, zText } from "./common.ts";

export const ACTION_KINDS = [
  "fs.read", "fs.write", "fs.delete", "shell.exec", "git.commit", "git.push", "net.fetch", "mcp.call", "pr.open",
] as const;
export const zActionKind = z.enum(ACTION_KINDS);
export type ActionKind = z.infer<typeof zActionKind>;

/** In order: each class is more strict than the class before it. */
export const ACTION_CLASSES = ["read", "write", "destructive"] as const;
export const zActionClass = z.enum(ACTION_CLASSES);
export type ActionClass = z.infer<typeof zActionClass>;

export function isAtLeast(actual: ActionClass, minimum: ActionClass): boolean {
  return ACTION_CLASSES.indexOf(actual) >= ACTION_CLASSES.indexOf(minimum);
}

/** The class of an action before a policy makes it more strict. */
export function baseClass(kind: ActionKind, forced = false): ActionClass {
  if (kind === "fs.read") return "read";
  return kind === "fs.delete" || (kind === "git.push" && forced) ? "destructive" : "write";
}

/**
 * The result of the path resolution of POL-22. The runtime resolves the path before it asks for a decision.
 * A path that is not resolved has no other data, so it cannot look like a path in the worktree.
 * `ROOT_FOLDER` is the top folder of the worktree. A rule such as `**` applies to it as to each other path.
 */
export const zPathResolution = z.union([
  z.strictObject({ status: z.literal("resolved"), location: z.literal("worktree"), path: zRepoPath.or(z.literal(ROOT_FOLDER)) }),
  z.strictObject({ status: z.literal("resolved"), location: z.enum(["other-run", "harness", "outside"]) }),
  z.strictObject({ status: z.literal("unresolved"), reason: z.enum(["not-found", "loop", "ambiguous", "error"]) }),
]);
export type PathResolution = z.infer<typeof zPathResolution>;

const isFile = (kind: ActionKind) => kind === "fs.read" || kind === "fs.write" || kind === "fs.delete";

export const zAction = z
  .strictObject({
    kind: zActionKind,
    class: zActionClass,
    /** The path, branch, host, command, or tool, as the agent asked for it. */
    target: zText,
    forced: z.literal(true).optional(),
    resolution: zPathResolution.optional(),
    digest: zSha256,
  })
  .refine((a) => a.forced === undefined || a.kind === "git.push", "only git.push can be forced")
  .refine((a) => isAtLeast(a.class, baseClass(a.kind, a.forced)), "the class is less strict than the class of the action")
  .refine((a) => (a.resolution !== undefined) === isFile(a.kind), "exactly the file actions have a path resolution")
  .refine((a) => a.kind === "fs.read" || a.resolution?.status !== "resolved" || a.resolution.location !== "worktree" || a.resolution.path !== ROOT_FOLDER, "only a read can name the top folder");
export type Action = z.infer<typeof zAction>;

/** Names one action with its full input. A decision for one digest does not apply to a different input (RUN-6). */
export function actionDigest(kind: ActionKind, target: string, input: unknown): Sha256 {
  return hashData({ kind, target, input });
}

export const zDecisionValue = z.enum(["allow", "ask", "deny"]);
export type DecisionValue = z.infer<typeof zDecisionValue>;
