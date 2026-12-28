// @req VER-16, VER-22
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { IncorrectInputError } from "./errors.ts";

/** The folders of a repository. They are found with file operations only: no git process starts in the repository. */
export interface RepositoryLocation {
  /** The folder with the working files. Absent for a bare repository. */
  readonly worktree?: string;
  readonly gitDir: string;
  /** The folder with the objects and the references. Different from `gitDir` in a linked worktree. */
  readonly commonDir: string;
}

/** The text of a normal file. A pipe or a device could stop the harness for all time, so it is not read. */
export function textOf(file: string): string | undefined {
  try {
    return statSync(file).isFile() ? readFileSync(file, "utf8") : undefined;
  } catch {
    return undefined;
  }
}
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

/** All folders of the repository: also the main folder and each linked worktree. */
export function foldersOf(at: RepositoryLocation): string[] {
  const main = at.commonDir.endsWith("/.git") ? [dirname(at.commonDir)] : [];
  const list = join(at.commonDir, "worktrees");
  const linked = (existsSync(list) ? readdirSync(list) : []).flatMap((n) => {
    const file = textOf(join(list, n, "gitdir"));
    return file === undefined ? [] : [dirname(resolve(join(list, n), file.trim()))];
  });
  return [...linked, ...(at.worktree === undefined ? [] : [at.worktree]), ...main, at.gitDir, at.commonDir];
}

/**
 * The configuration file, only if it is a part of this repository. `.git`, `commondir`, or `config` can point to a different
 * repository or to the configuration of the user. To read these is harmless, but the harness must not write there.
 */
export function ownConfigFile(at: RepositoryLocation): string {
  const config = join(at.commonDir, "config");
  const stop = (reason: string): never => {
    throw new IncorrectInputError(`the harness does not write to ${config}, because ${reason}. Examine .git first. If it is correct, for example in a submodule, give --target to repo verify`);
  };
  if (at.worktree === undefined) return stop("this repository has no working files");
  const entry = join(at.worktree, ".git");
  const kind = lstatSync(entry);
  if (kind.isDirectory()) {
    if (at.gitDir !== realpathSync(entry) || at.commonDir !== at.gitDir) return stop("it is not in the folder .git of this repository");
  } else {
    // Only the main repository can write the file that points back, so this shows that the worktree belongs to it.
    const back = kind.isFile() ? textOf(join(at.gitDir, "gitdir"))?.trim() : undefined;
    const isLinked = back !== undefined && dirname(at.gitDir) === join(at.commonDir, "worktrees") && nearest(resolve(at.gitDir, back)) === entry;
    if (!isLinked) return stop(".git is not a folder and not the file of a linked worktree");
  }
  if (lstatSync(config, { throwIfNoEntry: false })?.isFile() !== true) return stop("it is not a normal file");
  return config;
}

/** The path, or its first parent that exists. */
export function nearest(path: string): string {
  let p = resolve(path);
  while (!existsSync(p)) p = dirname(p);
  return p;
}

/** Compares files, not names, so a link or a different use of capital letters has no effect. */
export function isInside(path: string, folders: readonly string[]): boolean {
  const idOf = (p: string) => { const s = statSync(p); return `${s.dev}:${s.ino}`; };
  const forbidden = new Set(folders.filter((f) => existsSync(f)).map(idOf));
  const p = nearest(path);
  // The parents of a link are not the parents of its target.
  for (let dir = realpathSync(p); ; dir = dirname(dir)) {
    if (forbidden.has(idOf(dir))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/**
 * The full path of the program `git`. An agent can write to the repository, so a program in it is never used:
 * `node_modules/.bin` is in the search path if a package script starts the harness.
 */
export function findGit(at: RepositoryLocation, searchPath: string): string {
  for (const dir of searchPath.split(delimiter)) {
    const file = join(dir, "git");
    if (isAbsolute(dir) && existsSync(file) && statSync(file).isFile() && !isInside(dir, foldersOf(at)) && !isInside(file, foldersOf(at))) return realpathSync(file);
  }
  throw new IncorrectInputError("the program git is not in the search path, outside the repository");
}
