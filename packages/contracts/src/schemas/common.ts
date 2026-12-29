import { z } from "zod";
import type { Sha256 } from "../formats/canonical.ts";

/** An identifier: letters, digits, and `. _ : -`. It cannot change a path or a command. */
export const zId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
export const zText = z.string().min(1);
export const zTimestamp = z.iso.datetime({ offset: false });
export const zSha256 = z.templateLiteral(["sha256:", z.string().regex(/^[0-9a-f]{64}$/)]) satisfies z.ZodType<Sha256>;
/** A full git object name, SHA-1 or SHA-256. A short name is ambiguous. */
export const zCommit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const zCount = z.int().nonnegative();
export const zPositive = z.int().positive();
export const zVersion1 = z.literal(1);
export const zVersion2 = z.literal(2);
/** A day with no time, for example the expiry date of a waiver. */
export const zDate = z.iso.date();
/** One entry in a file: a second one with the same name is an error. */
export const isUnique = (names: readonly string[]): boolean => new Set(names).size === names.length;

const hasUnsafePart = (p: string) =>
  p.startsWith("/") || p.includes("\\") || p.includes("\0") || p.split("/").some((s) => s === ".." || s === "." || s === "");

/** A path in a repository: relative, with `/`, and with no `.` or `..` part. */
export const zRepoPath = zText.refine((p) => !hasUnsafePart(p), "the path must be relative and normalized");
/** The top folder of a repository. It is not a `zRepoPath`: only a read can name it, and the read gives the names in it. */
export const ROOT_FOLDER = ".";
/** A pattern for repository paths. `matchesPath` gives the meaning of `*`, `?`, and `**`. */
export const zPathPattern = zText.refine((p) => !hasUnsafePart(p), "the pattern must be relative and normalized");

export const zAssuranceLevel = z.enum(["A0", "A1", "A2", "A3"]);
export type AssuranceLevel = z.infer<typeof zAssuranceLevel>;

/** One phase of the work of an engine. The state of the run has the same name. */
export const zPhase = z.enum(["planning", "running", "repairing"]);
export type Phase = z.infer<typeof zPhase>;
