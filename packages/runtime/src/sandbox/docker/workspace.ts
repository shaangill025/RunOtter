// @req SBX-2, SBX-10, POL-22, VER-12
import { type Archive, type ArchiveEntry, MAX_FILE_BYTES, type SandboxRefusal, zRepoPath } from "@harness/contracts";
import { type Kind, type Place, TREE, isBelow, parentsOf } from "./layout.ts";
import { type TarFile, readTar } from "./tar.ts";

export class Refusal extends Error {
  readonly reason: SandboxRefusal;
  constructor(reason: SandboxRefusal) {
    super(reason);
    this.reason = reason;
  }
}

export async function* noFiles(): Archive {
  // An archive with no entry.
}

/**
 * The entries of an archive below `root`, each one examined. A link stays a link and nothing goes through it. The content
 * of a masked path does not leave this function. `kinds` gets each path. `maskOf` gives the path itself or a folder above it.
 */
export async function* checkedFiles(files: Archive, signal: AbortSignal, root: string, kinds: Map<string, Kind>, maskOf: (path: string) => string | undefined = () => undefined): AsyncGenerator<TarFile> {
  for await (const e of files) {
    if (signal.aborted) throw new Refusal("aborted");
    if (e.type === "refused" || !zRepoPath.safeParse(e.path).success || !e.path.isWellFormed()) throw new Refusal("invalid");
    const mask = maskOf(e.path);
    const path = mask ?? e.path, kind: Kind = mask !== undefined && mask !== e.path ? "folder" : e.type;
    for (const p of parentsOf(path)) {
      const above = kinds.get(p);
      if (above !== undefined && above !== "folder") throw new Refusal("invalid");
      if (above === undefined) yield { type: "folder", path: `${root}/${p}` };
      kinds.set(p, "folder");
    }
    const before = kinds.get(path);
    if (before === "folder" && kind === "folder") continue;
    // Two entries with one path: the second one would replace the first one, or go through it.
    if (before !== undefined) throw new Refusal("invalid");
    kinds.set(path, kind);
    const at = `${root}/${path}`;
    if (kind === "folder" || e.type === "folder") yield { type: "folder", path: at };
    else if (e.type === "link") {
      if (e.target === "" || e.target.includes("\0") || !e.target.isWellFormed()) throw new Refusal("invalid");
      yield { type: "link", path: at, target: e.target };
    } else {
      if (e.content.length > MAX_FILE_BYTES) throw new Refusal("invalid");
      yield { type: "file", path: at, mode: e.executable ? 0o755 : 0o644, content: mask === undefined ? e.content : new Uint8Array() };
    }
  }
  if (signal.aborted) throw new Refusal("aborted");
}

/** Empty files and folders, with the folders above them that do not exist. */
export function* placeFiles(places: readonly Place[], exists: (path: string) => boolean): Generator<TarFile> {
  const made = new Set<string>();
  for (const { path, kind } of places) {
    for (const p of parentsOf(path)) {
      if (exists(p) || made.has(p)) continue;
      made.add(p);
      yield { type: "folder", path: `${TREE}/${p}` };
    }
    yield { type: kind, path: `${TREE}/${path}` };
  }
}

/**
 * The files of the volume as data. A masked file is empty, and nothing below a masked folder is visible. A hard link gets
 * the content of its target, which must be in the same archive. `sockets`: the archive of Docker silently leaves them out.
 */
export async function* readWorkspace(tar: AsyncIterable<Buffer>, masked: readonly string[], contentOf: (path: string) => Promise<Uint8Array | undefined>, sockets: readonly ArchiveEntry[]): AsyncGenerator<ArchiveEntry> {
  const files = new Map<string, "file" | "file-too-large">();
  for await (const e of readTar(tar, TREE)) {
    if (e.type === "file") files.set(e.path, "file");
    if (e.type === "refused" && e.reason === "file-too-large") files.set(e.path, e.reason);
    if (masked.some((m) => isBelow(e.path, m))) continue;
    if (masked.includes(e.path)) {
      yield e.type === "folder" ? e : { type: "file", path: e.path, executable: false, content: new Uint8Array() };
    } else if (e.type !== "hard-link") yield e;
    else if (files.get(e.target) === "file-too-large") yield { type: "refused", path: e.path, reason: "file-too-large" };
    else {
      const content = files.has(e.target) ? await contentOf(e.target) : undefined;
      if (content === undefined) throw new Error("the archive has a hard link whose target is not in it");
      yield { type: "file", path: e.path, executable: e.executable, content };
    }
  }
  yield* sockets;
}
