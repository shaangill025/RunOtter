// @req VER-5, VER-22
import { execFile, spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { foldPath } from "@harness/contracts";
import { IncorrectInputError } from "./errors.ts";
import { type RepositoryLocation, findGit, locateRepository, ownConfigFile, textOf } from "./location.ts";

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** The rules of git for a reference name, but more strict. It cannot leave the folder of the references. */
const REF = /^refs\/(?!.*(?:\.\.|\/\/|\/\.|@\{|\.lock(?:\/|$)))[^\0-\x20\x7f~^:?*[\\]*[^\0-\x20\x7f~^:?*[\\./]$/;

/** Reads a reference as data. It follows symbolic references. */
export function readRef(at: RepositoryLocation, name: string, depth = 0): string | undefined {
  if (!REF.test(name)) throw new IncorrectInputError(`${name} is not a correct reference name`);
  if (existsSync(join(at.commonDir, "reftable"))) throw new IncorrectInputError("the reftable format of git is not supported");
  const loose = textOf(join(at.commonDir, name))?.trim();
  if (loose !== undefined) {
    if (SHA.test(loose)) return loose;
    const target = symbolicTarget(loose);
    if (target === undefined || depth > 4) throw new IncorrectInputError(`the reference ${name} is damaged`);
    return readRef(at, target, depth + 1);
  }
  for (const line of (textOf(join(at.commonDir, "packed-refs")) ?? "").split("\n"))
    if (line.endsWith(` ${name}`) && SHA.test(line.slice(0, -name.length - 1))) return line.slice(0, -name.length - 1);
  return undefined;
}

const symbolicTarget = (text: string) => /^ref: (\S+)$/.exec(text)?.[1];

/** The target of a symbolic reference, for example of `refs/remotes/origin/HEAD`. */
export function readSymbolicRef(at: RepositoryLocation, name: string): string | undefined {
  return symbolicTarget(textOf(join(at.commonDir, name))?.trim() ?? "");
}

export type ChangeKind = "added" | "changed" | "deleted";
export interface Change {
  readonly path: string;
  readonly change: ChangeKind;
  readonly before?: TreeEntry;
  readonly after?: TreeEntry;
}
export interface TreeEntry {
  readonly mode: string;
  readonly sha: string;
}
/** A normal file. A link, a folder, and a submodule are not. */
export const isFile = (e: TreeEntry | undefined): e is TreeEntry => e?.mode.startsWith("100") === true;

const PRIVATE_CONFIG = `[core]
\thooksPath = /dev/null
\tattributesFile = /dev/null
\tfsmonitor = false
\tsymlinks = true
\tprotectHFS = true
\tprotectNTFS = true
\tcommitGraph = false
\tmultiPackIndex = false
[pack]
\tuseBitmaps = false
`;
const TIME_LIMIT_MS = 600_000;

/**
 * Reads commits through a new private git folder. The configuration, hooks, filters, and file monitor of the repository,
 * the user, and the computer have no effect.
 *
 * git does not compare a stored object with its name, and it trusts the commit graph. An agent can change both in the
 * folder `.git`. Thus the reader copies the necessary objects: `index-pack` calculates each name from the content.
 * An object that was changed gets a different name, and the reader then does not find the correct one.
 */
export class GitReader {
  readonly at: RepositoryLocation;
  readonly #dir: string;
  readonly #git: string;
  /** Has the objects of the repository as alternates. Only the copy reads it. */
  readonly #source: string;
  readonly #program: string;
  /** The history of the repository is not complete, or an agent wrote that it is not. */
  isShallow = false;
  readonly #copied = new Map<string, Promise<void>>();
  readonly #env: NodeJS.ProcessEnv;

  private constructor(at: RepositoryLocation, dir: string, program: string) {
    this.at = at;
    this.#dir = dir;
    this.#git = join(dir, "git");
    this.#source = join(dir, "source");
    this.#program = program;
    this.#env = {
      PATH: "/usr/bin:/bin", HOME: dir, LC_ALL: "C", TMPDIR: dir,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
      GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_DIR: this.#git,
      // The search for a repository must not go above the private folder.
      GIT_CEILING_DIRECTORIES: dirname(dir),
    };
  }

  static async open(start: string): Promise<GitReader> {
    const at = locateRepository(start);
    const program = findGit(at, process.env["PATH"] ?? "");
    const reader = new GitReader(at, realpathSync(mkdtempSync(join(tmpdir(), "harness-git-"))), program);
    try {
      await reader.#init();
    } catch (e) {
      reader.close();
      throw e;
    }
    return reader;
  }

  async #init(): Promise<void> {
    const format = (await this.configValue("extensions.objectFormat")) ?? "sha1";
    if (format !== "sha1" && format !== "sha256") throw new IncorrectInputError(`the object format ${format} is not supported`);
    await this.#run(["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, this.#git]);
    appendFileSync(join(this.#git, "config"), PRIVATE_CONFIG);
    const objects = join(this.at.commonDir, "objects");
    if (/[\n"]/.test(objects)) throw new IncorrectInputError("the path of the repository contains a character that git cannot use");
    const shallow = textOf(join(this.at.commonDir, "shallow"));
    this.isShallow = shallow !== undefined && shallow.trim() !== "";
    if (shallow !== undefined) writeFileSync(join(this.#git, "shallow"), shallow);
    cpSync(this.#git, this.#source, { recursive: true });
    mkdirSync(join(this.#source, "objects/info"), { recursive: true });
    writeFileSync(join(this.#source, "objects/info/alternates"), `${objects}\n`);
  }

  close(): void {
    rmSync(this.#dir, { recursive: true, force: true, maxRetries: 3 });
  }

  /** One value of the configuration file of the repository, as data. Included files are not read. */
  async configValue(key: string): Promise<string | undefined> {
    const text = textOf(join(this.at.commonDir, "config"));
    if (text === undefined) return undefined;
    const file = join(this.#dir, "config-of-the-repository");
    writeFileSync(file, text);
    const r = await this.#start(["config", "--file", file, "--no-includes", "--get", key]);
    if (r.code === 0) return r.out.toString("utf8").replace(/\n$/, "");
    if (r.code === 1) return undefined;
    throw new IncorrectInputError(`the git configuration of the repository is not correct: ${r.err}`);
  }

  /** Writes one value to the configuration file of this repository, and to no other file. git reads no other file and starts no program for this. */
  async setConfigValue(key: string, value: string): Promise<void> {
    const file = ownConfigFile(this.at);
    if (value.startsWith("-")) throw new IncorrectInputError(`the value ${value} starts with a hyphen`);
    await this.#run(["config", "--file", file, "--replace-all", key, value]);
  }

  readRef(name: string): string | undefined {
    return readRef(this.at, name);
  }

  /** The commit of the working files. Undefined if the branch has no commit. */
  head(): string | undefined {
    const text = textOf(join(this.at.gitDir, "HEAD"))?.trim() ?? "";
    if (SHA.test(text)) return text;
    const name = symbolicTarget(text);
    if (name === undefined) throw new IncorrectInputError("the file HEAD of the repository is damaged");
    return this.readRef(name);
  }

  /** Copies a commit and all its ancestors, with no files. */
  async requireCommit(sha: string, what: string): Promise<void> {
    const wrong = new IncorrectInputError(`${what} ${sha} is not a commit in this repository, or its history is damaged`);
    if (!SHA.test(sha)) throw wrong;
    let r = await this.#start(["cat-file", "-t", sha]);
    if (r.code !== 0) {
      try {
        await this.#copyOnce(sha, ["--filter=tree:0"], []);
      } catch (e) {
        throw e instanceof IncorrectInputError ? wrong : e;
      }
      r = await this.#start(["cat-file", "-t", sha]);
    }
    if (r.code !== 0 || r.out.toString().trim() !== "commit") throw wrong;
  }

  /** Copies all folders and files of a commit, and makes sure that none is absent, damaged, or two times in a folder. */
  async #requireFiles(commit: string): Promise<void> {
    await this.requireCommit(commit, "the commit");
    // The commit is copied, so its content is correct. The first line names the root folder.
    const tree = /^tree ([0-9a-f]+)\n/.exec((await this.#run(["cat-file", "commit", commit])).toString("latin1"))?.[1];
    if (tree === undefined) throw new IncorrectInputError(`the commit ${commit} is damaged`);
    try {
      await this.#copyOnce(tree, [], ["--fsck-objects"]);
      await this.#run(["rev-list", "--objects", "--quiet", tree]);
    } catch (e) {
      if (e instanceof IncorrectInputError) throw new IncorrectInputError(`the files of the commit ${commit} are absent or damaged: ${e.message}`);
      throw e;
    }
  }

  /** The form is examined only for files: an old commit with an unusual date must not prevent a verification. */
  #copyOnce(object: string, select: string[], examine: string[]): Promise<void> {
    const known = this.#copied.get(object);
    if (known !== undefined) return known;
    const copy = this.#copy(object, select, examine);
    this.#copied.set(object, copy);
    return copy;
  }

  #copy(object: string, select: string[], examine: string[]): Promise<void> {
    return new Promise((done, fail) => {
      const start = (gitDir: string, args: string[]) => spawn(this.#program, args, { cwd: this.#dir, env: { ...this.#env, GIT_DIR: gitDir }, timeout: TIME_LIMIT_MS, stdio: ["pipe", "pipe", "pipe"] });
      const from = start(this.#source, ["pack-objects", "--revs", "--stdout", "-q", ...select]);
      const to = start(this.#git, ["index-pack", "--stdin", ...examine]);
      let message = "", open = 2, failed = false;
      const end = (code: number | null) => {
        if (code !== 0) failed = true;
        if (--open > 0) return;
        if (failed) fail(new IncorrectInputError(`git cannot copy the object ${object}: ${message.trim().slice(0, 500)}`));
        else done();
      };
      for (const p of [from, to]) {
        p.stderr.on("data", (c: Buffer) => { if (message.length < 2000) message += c.toString("utf8"); });
        p.stdin.on("error", () => { /* The other process stopped. Its exit code shows the reason. */ });
        p.on("error", fail);
        p.on("close", end);
      }
      to.stdout.resume();
      from.stdout.pipe(to.stdin);
      from.stdin.end(`${object}\n`);
    });
  }

  async mergeBases(a: string, b: string): Promise<string[]> {
    const r = await this.#start(["merge-base", "--all", a, b]);
    if (r.code > 1) throw new IncorrectInputError(`git cannot calculate the merge base: ${r.err}`);
    return r.out.toString().split("\n").filter((l) => l !== "");
  }

  /** Renames are a deletion and an addition, so no user setting can hide a deleted path. */
  async changes(base: string, commit: string): Promise<Change[]> {
    await this.#requireFiles(base);
    await this.#requireFiles(commit);
    const out = await this.#run(["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv", base, commit]);
    const parts = out.toString("utf8").split("\0");
    const changes: Change[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [, before, after, from, to] = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]$/.exec(parts[i] ?? "") ?? [];
      const path = parts[i + 1];
      if (before === undefined || after === undefined || from === undefined || to === undefined || path === undefined)
        throw new Error("git gave a list of changes that the harness cannot read");
      changes.push({
        path,
        change: before === "000000" ? "added" : after === "000000" ? "deleted" : "changed",
        ...(before === "000000" ? {} : { before: { mode: before, sha: from } }),
        ...(after === "000000" ? {} : { after: { mode: after, sha: to } }),
      });
    }
    return changes;
  }

  /**
   * The changed paths that a file system can join with a different path of the commit, for example `SRC/a` and `src/b`.
   * The checkout can then be different from the list of changes.
   */
  async collisions(commit: string, changes: readonly Change[]): Promise<{ path: string; with: string }[]> {
    await this.#requireFiles(commit);
    const all = (await this.#run(["ls-tree", "-r", "-t", "-z", "--name-only", "--full-tree", commit])).toString("utf8").split("\0");
    const byFold = new Map<string, string[]>();
    for (const p of all) byFold.set(foldPath(p), [...(byFold.get(foldPath(p)) ?? []), p]);
    return changes.flatMap((c) => {
      if (c.after === undefined) return [];
      const parts = c.path.split("/");
      const other = parts.flatMap((_, i) => {
        const part = parts.slice(0, i + 1).join("/");
        return (byFold.get(foldPath(part)) ?? []).filter((p) => p !== part);
      });
      return other[0] === undefined ? [] : [{ path: c.path, with: other[0] }];
    });
  }

  /** All files and links of a commit, with no folders and no submodules. */
  async files(commit: string): Promise<Map<string, TreeEntry>> {
    await this.#requireFiles(commit);
    const out = (await this.#run(["ls-tree", "-r", "-z", "--full-tree", commit])).toString("utf8");
    // One record at a time: the name of a submodule can look like a record.
    return new Map(out.split("\0").flatMap((record) => {
      const [, mode, sha, path] = /^(\d{6}) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(record) ?? [];
      return mode === undefined || sha === undefined || path === undefined ? [] : [[path, { mode, sha }] as const];
    }));
  }

  /** The entry of one path in a commit, or undefined. */
  async entry(commit: string, path: string): Promise<TreeEntry | undefined> {
    await this.#requireFiles(commit);
    const out = (await this.#run(["--literal-pathspecs", "ls-tree", "-z", "--full-tree", commit, "--", path])).toString("utf8");
    const [, mode, sha] = /^(\d{6}) \w+ ([0-9a-f]+)\t/.exec(out) ?? [];
    return mode === undefined || sha === undefined ? undefined : { mode, sha };
  }

  blob(sha: string): Promise<Buffer> {
    return this.#run(["cat-file", "blob", sha]);
  }

  /**
   * Writes the files of a commit, or of one folder of it, to a new folder. The folder contains no git data.
   * No filter operates, so a file of Git LFS stays a pointer.
   */
  async checkout(commit: string, target: string, folder?: string): Promise<void> {
    await this.#requireFiles(commit);
    const tree = folder === undefined ? commit : `${commit}:${folder}`;
    mkdirSync(target, { mode: 0o700 });
    if (!lstatSync(target).isDirectory()) throw new Error("the target of the checkout is not a folder");
    const index = join(this.#dir, `index-${process.hrtime.bigint()}`);
    const over = { GIT_INDEX_FILE: index, GIT_WORK_TREE: target };
    try {
      await this.#run(["read-tree", tree], over, target);
      await this.#run(["checkout-index", "--all", "--quiet"], over, target);
    } finally {
      rmSync(index, { force: true });
    }
  }

  async #run(args: string[], env: NodeJS.ProcessEnv = {}, cwd = this.#dir): Promise<Buffer> {
    const r = await this.#start(args, env, cwd);
    if (r.code !== 0) throw new IncorrectInputError(`git ${args[0] ?? ""} failed: ${r.err || `code ${r.code}`}`);
    return r.out;
  }

  #start(args: string[], env: NodeJS.ProcessEnv = {}, cwd = this.#dir): Promise<{ code: number; out: Buffer; err: string }> {
    return new Promise((done, fail) => {
      execFile(this.#program, args, { cwd, env: { ...this.#env, ...env }, encoding: "buffer", timeout: TIME_LIMIT_MS, maxBuffer: 256 * 1024 * 1024 }, (e, out, err) => {
        if (e !== null && typeof e.code !== "number") fail(new Error(`git did not operate: ${e.message}`));
        else done({ code: e === null ? 0 : Number(e.code), out, err: err.toString("utf8").trim().slice(0, 500) });
      });
    });
  }
}
