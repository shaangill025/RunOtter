// @req VER-5, VER-22
import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { IncorrectInputError } from "./errors.ts";

/** The folders of a repository. They are found with file operations only: no git process starts in the repository. */
export interface RepositoryLocation {
  /** The folder with the working files. Absent for a bare repository. */
  readonly worktree?: string;
  readonly gitDir: string;
  /** The folder with the objects and the references. Different from `gitDir` in a linked worktree. */
  readonly commonDir: string;
}

const textOf = (file: string): string | undefined => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};
const isGitDir = (dir: string) => existsSync(join(dir, "HEAD")) && (existsSync(join(dir, "objects")) || existsSync(join(dir, "commondir")));

export function locateRepository(start: string): RepositoryLocation {
  let real: string;
  try {
    real = realpathSync(start);
  } catch {
    throw new IncorrectInputError(`the folder ${start} does not exist`);
  }
  for (let dir = real; ; dir = dirname(dir)) {
    const entry = join(dir, ".git");
    const found = existsSync(entry) ? gitDirOf(entry) : isGitDir(dir) ? dir : undefined;
    if (found !== undefined) {
      const gitDir = realpathSync(found);
      const common = textOf(join(gitDir, "commondir"))?.trim();
      const commonDir = common === undefined ? gitDir : realpathSync(resolve(gitDir, common));
      return { ...(found === dir ? {} : { worktree: dir }), gitDir, commonDir };
    }
    if (dirname(dir) === dir) throw new IncorrectInputError(`${start} is not in a git repository`);
  }
}

function gitDirOf(entry: string): string {
  if (statSync(entry).isDirectory()) {
    if (isGitDir(entry)) return entry;
  } else {
    const target = /^gitdir: (.+?)\r?\n?$/.exec(textOf(entry) ?? "")?.[1];
    const dir = target === undefined ? undefined : isAbsolute(target) ? target : resolve(dirname(entry), target);
    if (dir !== undefined && isGitDir(dir)) return dir;
  }
  throw new IncorrectInputError(`${entry} does not show a git repository`);
}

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

/**
 * Reads commits through a new private git folder, which uses only the objects of the repository.
 * The configuration, hooks, filters, and file monitor of the repository, the user, and the computer have no effect.
 */
export class GitReader {
  readonly at: RepositoryLocation;
  readonly #dir: string;
  readonly #git: string;
  readonly #env: NodeJS.ProcessEnv;

  private constructor(at: RepositoryLocation, dir: string) {
    this.at = at;
    this.#dir = dir;
    this.#git = join(dir, "git");
    this.#env = {
      PATH: process.env["PATH"], HOME: dir, LC_ALL: "C", TMPDIR: dir,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
      GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_DIR: this.#git,
      // The search for a repository must not go above the private folder.
      GIT_CEILING_DIRECTORIES: dirname(dir),
    };
  }

  static async open(start: string): Promise<GitReader> {
    const at = locateRepository(start);
    const reader = new GitReader(at, realpathSync(mkdtempSync(join(tmpdir(), "harness-git-"))));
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
    for (const [k, v] of [["core.hooksPath", "/dev/null"], ["core.fsmonitor", "false"], ["core.protectHFS", "true"], ["core.protectNTFS", "true"], ["core.symlinks", "true"], ["core.attributesFile", "/dev/null"]] as const)
      await this.#run(["config", k, v]);
    const objects = join(this.at.commonDir, "objects");
    if (/[\n"]/.test(objects)) throw new IncorrectInputError("the path of the repository contains a character that git cannot use");
    mkdirSync(join(this.#git, "objects/info"), { recursive: true });
    writeFileSync(join(this.#git, "objects/info/alternates"), `${objects}\n`);
    const shallow = textOf(join(this.at.commonDir, "shallow"));
    if (shallow !== undefined) writeFileSync(join(this.#git, "shallow"), shallow);
  }

  close(): void {
    rmSync(this.#dir, { recursive: true, force: true, maxRetries: 3 });
  }

  /** One value of the configuration file of the repository, as data. Included files are not read. */
  async configValue(key: string): Promise<string | undefined> {
    const file = join(this.at.commonDir, "config");
    if (!existsSync(file)) return undefined;
    const r = await this.#start(["config", "--file", file, "--no-includes", "--get", key]);
    if (r.code === 0) return r.out.toString("utf8").replace(/\n$/, "");
    if (r.code === 1) return undefined;
    throw new IncorrectInputError(`the git configuration of the repository is not correct: ${r.err}`);
  }

  async requireCommit(sha: string, what: string): Promise<void> {
    const r = SHA.test(sha) ? await this.#start(["cat-file", "-t", sha]) : undefined;
    if (r?.code !== 0 || r.out.toString().trim() !== "commit") throw new IncorrectInputError(`${what} ${sha} is not a commit in this repository`);
  }

  async mergeBases(a: string, b: string): Promise<string[]> {
    const r = await this.#start(["merge-base", "--all", a, b]);
    if (r.code > 1) throw new IncorrectInputError(`git cannot calculate the merge base: ${r.err}`);
    return r.out.toString().split("\n").filter((l) => l !== "");
  }

  /** Renames are a deletion and an addition, so no user setting can hide a deleted path. */
  async changes(base: string, commit: string): Promise<Change[]> {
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

  /** The entry of one path in a commit, or undefined. */
  async entry(commit: string, path: string): Promise<TreeEntry | undefined> {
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
  async checkout(tree: string, target: string): Promise<void> {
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
      execFile("git", args, { cwd, env: { ...this.#env, ...env }, encoding: "buffer", maxBuffer: 256 * 1024 * 1024 }, (e, out, err) => {
        if (e !== null && typeof e.code !== "number") fail(new Error(`git did not operate: ${e.message}`));
        else done({ code: e === null ? 0 : Number(e.code), out, err: err.toString("utf8").trim().slice(0, 500) });
      });
    });
  }
}
