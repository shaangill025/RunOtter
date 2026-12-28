// @req SBX-10
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ArchiveEntry, MAX_FILE_BYTES, type WorkspaceCopy, foldPath, zRepoPath } from "@harness/contracts";
import { type PrivateGit, type TreeEntry, isFile, isSubmodule } from "@harness/verification";

export type RefusedReason =
  | Extract<ArchiveEntry, { type: "refused" }>["reason"]
  /** A file system or git can use the name as `.git`. */
  | "git-name"
  /** An entry that stays as it is (a submodule or a masked file) and an entry of the archive exclude each other. */
  | "path-conflict"
  /** A file system can join a folder with ignore rules, or a folder above it, with a different one. The rules could apply to both. */
  | "name-collision";
export interface RefusedPath {
  readonly path: string;
  readonly reason: RefusedReason;
}

export interface FileList {
  /** The full content of the new commit. */
  readonly entries: ReadonlyMap<string, TreeEntry>;
  /** If this is not empty, no commit is permitted. */
  readonly refused: readonly RefusedPath[];
  /** Each `.gitignore` that applied to the list, or that is in the target commit, and is different from the target commit. */
  readonly changed_ignore_files: readonly string[];
  /** The bytes of an entry that no commit has yet. `undefined`: a commit has them. */
  readonly newContent: (sha: string) => Uint8Array | undefined;
}

type Node =
  | { readonly type: "folder"; readonly children: Set<string> }
  | { readonly type: "refused"; readonly reason: RefusedReason }
  | { readonly type: "entry"; readonly entry: TreeEntry };

/**
 * Names that a file system or git can use for `.git`: other capital letters, hidden characters (HFS+), and the short name,
 * spaces and dots at the end, and streams of NTFS. It can refuse a harmless name such as `git~2`.
 */
export const isGitName = (name: string): boolean => /^(?:\.git|git~\d+)[ .]*(?::.*)?$/su.test(foldPath(name));

const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const parentsOf = (path: string) => path.split("/").slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join("/"));
const IGNORE = ".gitignore";

/**
 * Makes the list of files of SBX-10 from the archive of a stopped container. The archive is only data: nothing is
 * unpacked, and git sees only names, the copies of the `.gitignore` files, and bytes.
 *
 * `scratch` is an empty folder outside the archive. It gets the new contents and the ignore files.
 */
export async function listFiles(git: PrivateGit, copy: WorkspaceCopy, commits: { start: string; target: string; current: string }, scratch: string): Promise<FileList> {
  const start = await git.entries(commits.start), target = commits.target === commits.start ? start : await git.entries(commits.target);
  const current = commits.current === commits.start ? start : await git.entries(commits.current);
  const known = new Set([start, target, current].flatMap((m) => [...m.values()].map((e) => e.sha)));
  const store = new ContentStore(join(scratch, "content"), known, commits.start.length === 64 ? "sha256" : "sha1");
  try {
    const tree = new FileTree();
    for await (const e of copy.archive) tree.add(e, store);

    // An empty place at a path that did not exist is not a change. A place with content stays, so the diff guard finds it.
    for (const p of copy.placeholder_paths) {
      const node = tree.get(p);
      if (node?.type === "entry" && isFile(node.entry) && node.entry.sha === store.empty && !start.has(p)) tree.remove(p);
    }
    // These entries come from a commit, not from the archive. The agent can have changed a path before it was masked.
    const isMasked = (path: string) => copy.masked_paths.some((m) => path === m || path.startsWith(`${m}/`));
    for (const p of copy.masked_paths) tree.remove(p);
    const kept = new Map([...[...start].filter(([, e]) => isSubmodule(e)), ...[...current].filter(([path, e]) => !isSubmodule(e) && isMasked(path))]);

    const list = new Map<string, TreeEntry>(), refused = new Map<string, RefusedReason>();
    const accept = (path: string, node: Node) => {
      if (node.type === "entry") list.set(path, node.entry);
      else if (node.type === "refused") refused.set(path, node.reason);
    };
    const ignore = new IgnoreFolder(join(scratch, "ignore")), used = new Map<string, TreeEntry>();
    // One level of folders at a time, so one git process examines all names of a level.
    for (let level = [""]; level.length > 0;) {
      const names: { path: string; node: Node }[] = [];
      for (const folder of level) ignore.announce(folder);
      for (const folder of level) {
        const path = folder === "" ? IGNORE : `${folder}/${IGNORE}`, node = tree.get(path);
        const rules = isMasked(path) ? kept.get(path) : node?.type === "entry" ? node.entry : undefined;
        if (rules !== undefined) used.set(path, rules);
        // A link is not followed.
        if (isFile(rules) && !ignore.add(path, store.read(rules.sha) ?? (await git.blob(rules.sha)))) refused.set(path, "name-collision");
        for (const child of tree.childrenOf(folder)) names.push(child);
      }
      const asked = (c: { path: string; node: Node }) => (c.node.type === "folder" ? `${c.path}/` : c.path);
      const leftOut = await git.ignored(ignore.dir, names.map(asked));
      level = [];
      for (const c of names) {
        if (leftOut.has(asked(c))) continue;
        if (isGitName(nameOf(c.path))) refused.set(c.path, "git-name");
        else if (c.node.type === "folder") level.push(c.path);
        else accept(c.path, c.node);
      }
    }
    // An ignore rule must not remove a file that a commit has already.
    for (const path of new Set([...start.keys(), ...target.keys()])) {
      const node = tree.get(path);
      if (node !== undefined && !list.has(path)) accept(path, node);
    }

    for (const [path, entry] of kept) {
      if (list.has(path)) refused.set(path, "path-conflict");
      list.set(path, entry);
    }
    for (const path of list.keys()) for (const p of parentsOf(path)) if (list.has(p)) refused.set(path, "path-conflict");

    const paths = new Set([...used.keys(), ...[...target.keys(), ...list.keys()].filter((p) => nameOf(p) === IGNORE)]);
    const isChanged = (p: string) => {
      const now = used.get(p) ?? list.get(p), before = target.get(p);
      return now?.sha !== before?.sha || now?.mode !== before?.mode;
    };
    return {
      entries: list,
      refused: [...refused].map(([path, reason]) => ({ path, reason })).sort((a, b) => (a.path < b.path ? -1 : 1)),
      changed_ignore_files: [...paths].filter(isChanged).sort(),
      newContent: (sha) => store.read(sha),
    };
  } finally {
    store.finish();
  }
}

/** The names of the archive. An archive that a file system cannot contain is an error of the driver. */
class FileTree {
  readonly #nodes = new Map<string, Node>([["", { type: "folder", children: new Set() }]]);

  get(path: string): Node | undefined {
    return this.#nodes.get(path);
  }

  childrenOf(folder: string): { path: string; node: Node }[] {
    const node = this.#nodes.get(folder);
    return node?.type !== "folder" ? [] : [...node.children].flatMap((path) => {
      const child = this.#nodes.get(path);
      return child === undefined ? [] : [{ path, node: child }];
    });
  }

  add(e: ArchiveEntry, store: ContentStore): void {
    if (e.type !== "refused" && e.path.includes("\\")) { this.#put(e.path, { type: "refused", reason: "name-with-backslash" }); return; }
    if (e.type !== "refused" && !zRepoPath.safeParse(e.path).success) throw new Error(`the archive contains the path ${JSON.stringify(e.path)}, which is not permitted`);
    switch (e.type) {
      case "folder": this.#put(e.path, { type: "folder", children: new Set() }); break;
      case "refused": this.#put(e.path, { type: "refused", reason: e.reason }); break;
      case "link": this.#put(e.path, { type: "entry", entry: { mode: "120000", sha: store.add(Buffer.from(e.target)) } }); break;
      case "file":
        if (e.content.length > MAX_FILE_BYTES) this.#put(e.path, { type: "refused", reason: "file-too-large" });
        else this.#put(e.path, { type: "entry", entry: { mode: e.executable ? "100755" : "100644", sha: store.add(e.content) } });
    }
  }

  remove(path: string): void {
    const node = this.#nodes.get(path);
    if (node?.type === "folder") for (const child of node.children) this.remove(child);
    this.#nodes.delete(path);
    const parent = this.#nodes.get(parentOf(path));
    if (parent?.type === "folder") parent.children.delete(path);
  }

  #put(path: string, node: Node): void {
    let parent = this.#nodes.get("");
    for (const p of [...parentsOf(path), path]) {
      // The folder above is refused, and this result is sufficient.
      if (parent?.type === "refused") return;
      if (parent?.type !== "folder") throw new Error(`the archive contains ${path} below an entry that is not a folder`);
      parent.children.add(p);
      const old = this.#nodes.get(p);
      if (p !== path) {
        if (old === undefined) this.#nodes.set(p, { type: "folder", children: new Set() });
      } else if (old === undefined || node.type === "refused") this.#nodes.set(p, node);
      else if (old.type !== "refused" && !(old.type === "folder" && node.type === "folder")) throw new Error(`the archive contains ${path} two times`);
      parent = this.#nodes.get(p);
    }
  }
}

/**
 * The bytes that no commit has, in one file. The ignore rules can come after the files in the archive, and the files that
 * they leave out can be large, so the contents are not in the memory.
 */
class ContentStore {
  readonly empty: string;
  readonly #file: string;
  readonly #known: ReadonlySet<string>;
  readonly #algorithm: "sha1" | "sha256";
  readonly #places = new Map<string, { at: number; length: number }>();
  #descriptor: number | undefined;
  #end = 0;

  constructor(file: string, known: ReadonlySet<string>, algorithm: "sha1" | "sha256") {
    this.#file = file;
    this.#known = known;
    this.#algorithm = algorithm;
    this.empty = this.#hash(new Uint8Array());
    this.#descriptor = openSync(file, "wx", 0o600);
  }

  /** The name that git gives to these bytes. */
  #hash(content: Uint8Array): string {
    return createHash(this.#algorithm).update(`blob ${content.length}\0`).update(content).digest("hex");
  }

  add(content: Uint8Array): string {
    const sha = this.#hash(content);
    if (this.#known.has(sha) || this.#places.has(sha)) return sha;
    if (this.#descriptor === undefined) throw new Error("the store of contents is closed");
    for (let done = 0; done < content.length;) done += writeSync(this.#descriptor, content, done, content.length - done, this.#end + done);
    this.#places.set(sha, { at: this.#end, length: content.length });
    this.#end += content.length;
    return sha;
  }

  read(sha: string): Uint8Array | undefined {
    const place = this.#places.get(sha);
    if (place === undefined) return undefined;
    const content = Buffer.alloc(place.length), descriptor = openSync(this.#file, "r");
    try {
      for (let done = 0; done < place.length;) {
        const n = readSync(descriptor, content, done, place.length - done, place.at + done);
        if (n === 0) throw new Error("the store of contents is not complete");
        done += n;
      }
    } finally {
      closeSync(descriptor);
    }
    return content;
  }

  finish(): void {
    if (this.#descriptor !== undefined) closeSync(this.#descriptor);
    this.#descriptor = undefined;
  }
}

/**
 * A folder that contains only copies of the `.gitignore` files. The file system of the host can join names that are
 * different in the archive: `SRC` and `src`, or two Unicode forms of one name.
 */
class IgnoreFolder {
  readonly dir: string;
  /** Each folder of the list and each ignore file, by the name that a file system can use for it. */
  readonly #names = new Map<string, Set<string>>();

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { mode: 0o700 });
  }

  /** All folders of a level come first, also those with no rules: the rules of a different folder could apply to them. */
  announce(path: string): void {
    const names = this.#names.get(foldPath(path)) ?? new Set();
    this.#names.set(foldPath(path), names.add(path));
  }

  /** False, and no file, if the rules could apply to a different folder. */
  add(path: string, content: Uint8Array): boolean {
    this.announce(path);
    if ([...parentsOf(path), path].some((p) => (this.#names.get(foldPath(p))?.size ?? 0) > 1)) return false;
    mkdirSync(dirname(join(this.dir, path)), { recursive: true });
    writeFileSync(join(this.dir, path), content, { flag: "wx" });
    return true;
  }
}
