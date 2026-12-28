// @req VER-5, VER-22
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IncorrectInputError } from "./errors.ts";
import { type RepositoryLocation, locateRepository, ownConfigFile, textOf } from "./location.ts";
import { type Change, PrivateGit, type TreeEntry, isRefName, isSha, isSubmodule } from "./private-git.ts";

export { type Change, type ChangeKind, type TreeEntry, isFile } from "./private-git.ts";

/** Reads a reference as data. It follows symbolic references. */
export function readRef(at: RepositoryLocation, name: string, depth = 0): string | undefined {
  if (!isRefName(name)) throw new IncorrectInputError(`${name} is not a correct reference name`);
  if (existsSync(join(at.commonDir, "reftable"))) throw new IncorrectInputError("the reftable format of git is not supported");
  const loose = textOf(join(at.commonDir, name))?.trim();
  if (loose !== undefined) {
    if (isSha(loose)) return loose;
    const target = symbolicTarget(loose);
    if (target === undefined || depth > 4) throw new IncorrectInputError(`the reference ${name} is damaged`);
    return readRef(at, target, depth + 1);
  }
  for (const line of (textOf(join(at.commonDir, "packed-refs")) ?? "").split("\n"))
    if (line.endsWith(` ${name}`) && isSha(line.slice(0, -name.length - 1))) return line.slice(0, -name.length - 1);
  return undefined;
}

const symbolicTarget = (text: string) => /^ref: (\S+)$/.exec(text)?.[1];

/** The target of a symbolic reference, for example of `refs/remotes/origin/HEAD`. */
export function readSymbolicRef(at: RepositoryLocation, name: string): string | undefined {
  return symbolicTarget(textOf(join(at.commonDir, name))?.trim() ?? "");
}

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
  /** Contains only what the reader copied. It stays after `close` if the caller gave its folder. */
  readonly git: PrivateGit;
  readonly #dir: string;
  /** Has the objects of the repository as alternates. Only the copy reads it. */
  readonly #source: string;
  /** The history of the repository is not complete, or an agent wrote that it is not. */
  readonly isShallow: boolean;
  readonly #copied = new Map<string, Promise<void>>();

  private constructor(at: RepositoryLocation, dir: string, git: PrivateGit) {
    this.at = at;
    this.git = git;
    this.#dir = dir;
    this.#source = join(dir, "source");
    const shallow = textOf(join(at.commonDir, "shallow"));
    this.isShallow = shallow !== undefined && shallow.trim() !== "";
    if (shallow !== undefined) writeFileSync(join(git.dir, "shallow"), shallow);
    git.makeSource(this.#source, join(at.commonDir, "objects"));
  }

  /** `folder`: a new folder for the copied git data. Without it, `close` removes the data. */
  static async open(start: string, folder?: string): Promise<GitReader> {
    const at = locateRepository(start);
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-git-")));
    try {
      return new GitReader(at, dir, await PrivateGit.create(folder ?? join(dir, "git"), at));
    } catch (e) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      throw e;
    }
  }

  close(): void {
    rmSync(this.#dir, { recursive: true, force: true, maxRetries: 3 });
  }

  /** One value of the configuration file of the repository, as data. Included files are not read. */
  async configValue(key: string): Promise<string | undefined> {
    const text = textOf(join(this.at.commonDir, "config"));
    return text === undefined ? undefined : this.git.configValue(text, key);
  }

  /** Writes one value to the configuration file of this repository, and to no other file. git reads no other file and starts no program for this. */
  async setConfigValue(key: string, value: string): Promise<void> {
    const file = ownConfigFile(this.at);
    if (value.startsWith("-")) throw new IncorrectInputError(`the value ${value} starts with a hyphen`);
    await this.git.setConfigValue(file, key, value);
  }

  readRef(name: string): string | undefined {
    return readRef(this.at, name);
  }

  /** The commit of the working files. Undefined if the branch has no commit. */
  head(): string | undefined {
    const text = textOf(join(this.at.gitDir, "HEAD"))?.trim() ?? "";
    if (isSha(text)) return text;
    const name = symbolicTarget(text);
    if (name === undefined) throw new IncorrectInputError("the file HEAD of the repository is damaged");
    return this.readRef(name);
  }

  /** Copies a commit and all its ancestors, with no files. */
  async requireCommit(sha: string, what: string): Promise<void> {
    const wrong = new IncorrectInputError(`${what} ${sha} is not a commit in this repository, or its history is damaged`);
    if (!isSha(sha)) throw wrong;
    if (await this.git.isCommit(sha)) return;
    try {
      await this.#copyOnce(sha, ["--filter=tree:0"], []);
    } catch (e) {
      throw e instanceof IncorrectInputError ? wrong : e;
    }
    if (!(await this.git.isCommit(sha))) throw wrong;
  }

  /** Copies all folders and files of a commit, and makes sure that none is absent, damaged, or two times in a folder. */
  async requireFiles(commit: string): Promise<void> {
    await this.requireCommit(commit, "the commit");
    // The commit is copied, so its content is correct. The first line names the root folder.
    const tree = await this.git.treeOf(commit);
    try {
      await this.#copyOnce(tree, [], ["--fsck-objects"]);
      await this.git.requireComplete(tree);
    } catch (e) {
      if (e instanceof IncorrectInputError) throw new IncorrectInputError(`the files of the commit ${commit} are absent or damaged: ${e.message}`);
      throw e;
    }
  }

  /** The form is examined only for files: an old commit with an unusual date must not prevent a verification. */
  #copyOnce(object: string, select: string[], examine: string[]): Promise<void> {
    const known = this.#copied.get(object);
    if (known !== undefined) return known;
    const copy = this.git.copyFrom(this.#source, object, select, examine);
    this.#copied.set(object, copy);
    return copy;
  }

  mergeBases(a: string, b: string): Promise<string[]> {
    return this.git.mergeBases(a, b);
  }

  async changes(base: string, commit: string): Promise<Change[]> {
    await this.requireFiles(base);
    await this.requireFiles(commit);
    return this.git.changes(base, commit);
  }

  async collisions(commit: string, changes: readonly Change[]): Promise<{ path: string; with: string }[]> {
    await this.requireFiles(commit);
    return this.git.collisions(commit, changes);
  }

  /** All files and links of a commit, with no folders and no submodules. */
  async files(commit: string): Promise<Map<string, TreeEntry>> {
    await this.requireFiles(commit);
    return new Map([...(await this.git.entries(commit))].filter(([, e]) => !isSubmodule(e)));
  }

  /** The entry of one path in a commit, or undefined. */
  async entry(commit: string, path: string): Promise<TreeEntry | undefined> {
    await this.requireFiles(commit);
    return this.git.entry(commit, path);
  }

  blob(sha: string): Promise<Buffer> {
    return this.git.blob(sha);
  }

  async checkout(commit: string, target: string, folder?: string): Promise<void> {
    await this.requireFiles(commit);
    await this.git.checkout(commit, target, folder);
  }
}
