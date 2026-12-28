// @req SBX-2, SBX-10, POL-22, VER-12
import { type Archive, type ArchiveEntry, MAX_FILE_BYTES, type SandboxRefusal, zRepoPath } from "@harness/contracts";
import { type Kind, type Place, TREE, parentsOf } from "./layout.ts";
import { type RawEntry, type TarFile, readTar } from "./tar.ts";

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
 * The limits for reading a volume. The daemon must not hold the harness for ever, and the files must not be larger than
 * the disk limit. `bytes` counts each name of a file, and 512 more for each entry, as the measurement of the volume does.
 */
export interface ReadLimits {
  readonly bytes: number;
  /** All the time in which the harness waits for Docker. The time of the consumer does not count. */
  readonly wait_ms: number;
  /** The name of the volume, for the message. */
  readonly volume: string;
  /** The number of names in the volume without the sockets. The driver always gives it: Docker silently leaves out a path that is too long for it. */
  readonly names?: number;
}
type HardLink = Extract<RawEntry, { type: "hard-link" }>;
const ENTRY_BYTES = 512;
/** The most that one entry adds to an archive: its header, a pax header with its content, and the filling. */
const MAX_OVERHEAD = 4096;

/** The plan has a limit for the archive too, so the run fails. Nothing gives a part of the files: it could look complete. */
const tooLarge = ({ bytes, volume }: ReadLimits) => new Error(
  `the files of the run are larger than the disk limit of ${bytes} bytes, so the harness cannot use them and the work of this session is lost for the run. The Docker volume ${volume} has the files until the harness removes it`);

const notComplete = (found: number, { names, volume }: ReadLimits) => new Error(
  `the archive of Docker has ${found} of ${String(names)} names, probably because a path has more than about 4,000 bytes. The harness cannot use a part of the files, so the work of this session is lost for the run. The Docker volume ${volume} has the files until the harness removes it`);

/** Waits for each step of Docker, with one limit for all of them together. */
export class Patience {
  #left: number;
  constructor(ms: number) {
    this.#left = ms;
  }

  async wait<T>(work: Promise<T>): Promise<T> {
    const start = performance.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_done, fail) => {
        timer = setTimeout(() => { fail(new Error("Docker did not give the files of the run in the time limit")); }, Math.max(0, this.#left));
      })]);
    } finally {
      clearTimeout(timer);
      this.#left -= performance.now() - start;
    }
  }
}

/** The bytes of one stream of Docker. After an error or a stop, the stream is destroyed: its iterator could wait for ever. */
async function* patient(tar: AsyncIterable<Buffer> & { destroy?: () => unknown }, patience: Patience, limits: ReadLimits): AsyncGenerator<Buffer> {
  const source = tar[Symbol.asyncIterator]();
  let left = limits.bytes + (limits.bytes / ENTRY_BYTES) * MAX_OVERHEAD;
  try {
    for (;;) {
      const r = await patience.wait(source.next());
      if (r.done === true) return;
      left -= r.value.length;
      if (left < 0) throw tooLarge(limits);
      yield r.value;
    }
  } finally {
    if (tar.destroy) tar.destroy();
    else void source.return?.();
  }
}

/**
 * The files of the volume as data. A masked file is empty, and nothing below a masked folder is visible. `open` gives the
 * archive of one path. `sockets`: the archive of Docker silently leaves them out.
 *
 * A hard link gets the content of its target, which must be in the same archive. It comes after all other entries, because
 * Docker gives only one archive of a container at a time: a second request waits for the end of the first one.
 */
export async function* readWorkspace(open: (path: string) => Promise<AsyncIterable<Buffer>>, masked: readonly string[], sockets: readonly ArchiveEntry[], limits: ReadLimits): AsyncGenerator<ArchiveEntry> {
  const patience = new Patience(limits.wait_ms), hidden = new Set(masked), links = new Map<string, HardLink[]>();
  /** What a hard link can have as its target. For a file, only its size. */
  const targets = new Map<string, number | Extract<ArchiveEntry, { type: "link" | "refused" }>>();
  const isHidden = (path: string) => parentsOf(path).some((p) => hidden.has(p));
  let left = limits.bytes, found = 0;
  const count = (bytes: number) => {
    left -= bytes;
    if (left < 0) throw tooLarge(limits);
  };
  const read = async (path: string, root?: string) =>
    readTar(patient(await patience.wait(open(path)), patience, limits), root);
  for await (const e of await read(TREE, TREE)) {
    found++;
    count(ENTRY_BYTES + (e.type === "file" ? e.content.length : 0));
    if (e.type === "file") targets.set(e.path, e.content.length);
    else if (e.type === "link" || e.type === "refused") targets.set(e.path, e);
    if (isHidden(e.path)) continue;
    if (hidden.has(e.path)) yield e.type === "folder" ? e : { type: "file", path: e.path, executable: false, content: new Uint8Array() };
    else if (e.type === "hard-link") {
      const same = links.get(e.target);
      if (same === undefined) links.set(e.target, [e]);
      else same.push(e);
    } else yield e;
  }
  if (limits.names !== undefined && limits.names !== found) throw notComplete(found, limits);
  for (const [name, all] of links) {
    const target = targets.get(name);
    if (target === undefined) throw new Error("the archive has a hard link whose target is not in it");
    if (typeof target === "object") {
      // A symbolic link, a pipe, or a file that a commit must not contain: each name is the same thing.
      for (const { path } of all) yield { ...target, path };
      continue;
    }
    count(target * all.length);
    let content: Uint8Array | undefined;
    for await (const e of await read(`${TREE}/${name}`)) if (e.type === "file") content = e.content;
    if (content === undefined) throw new Error("the target of a hard link is not a file");
    for (const { path, executable } of all) yield { type: "file", path, executable, content };
  }
  for (const e of sockets) if (!hidden.has(e.path) && !isHidden(e.path)) yield e;
}
