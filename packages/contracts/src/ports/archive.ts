// @req SBX-10
/**
 * The content of a volume, as data. No code unpacks it in a folder of the host: on macOS, two names can become one file.
 * The reader gives `refused` in the place of an entry that a commit must not contain, so the run can fail with its path.
 */
export type ArchiveEntry =
  | { readonly type: "file"; readonly path: string; readonly executable: boolean; readonly content: Uint8Array }
  | { readonly type: "link"; readonly path: string; readonly target: string }
  | { readonly type: "folder"; readonly path: string }
  /** `path` has a visible form of the name. It is only for the message. */
  | { readonly type: "refused"; readonly path: string; readonly reason: "name-not-utf8" | "name-with-backslash" | "special-file" | "file-too-large" };

export type Archive = AsyncIterable<ArchiveEntry>;

/** The limit of SBX-10 for one file. */
export const MAX_FILE_BYTES = 100_000_000;

/** The archive of a stopped container, and the paths that the harness itself made there. */
export interface WorkspaceCopy {
  readonly archive: Archive;
  /** Empty places for protected paths that the commit does not have. A list of the changed files leaves them out. */
  readonly placeholder_paths: readonly string[];
  /** Paths that are empty in the container, with each path below them. The next candidate commit keeps the entry of the current one, or of the start commit while the run has no candidate commit. */
  readonly masked_paths: readonly string[];
}
