// @req REPO-12, VER-16
import { accessSync, constants, existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { ChecksFile } from "@harness/contracts";
import { IncorrectInputError, type RepositoryLocation } from "@harness/verification";

const SYSTEM_FOLDERS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const NAMES_A_SECRET = /TOKEN|SECRET|KEY|PASS|CRED|AUTH/i;

/** All folders of the repository: also the main folder and each linked worktree. */
function foldersOf(at: RepositoryLocation): string[] {
  const main = at.commonDir.endsWith("/.git") ? [dirname(at.commonDir)] : [];
  const list = join(at.commonDir, "worktrees");
  const linked = (existsSync(list) ? readdirSync(list) : []).flatMap((n) => {
    try {
      return [dirname(readFileSync(join(list, n, "gitdir"), "utf8").trim())];
    } catch {
      return [];
    }
  });
  return [...linked, ...(at.worktree === undefined ? [] : [at.worktree]), ...main, at.gitDir, at.commonDir];
}

/** The path, or its first parent that exists. */
function nearest(path: string): string {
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

export function evidenceFolder(option: string | undefined, at: RepositoryLocation, env: NodeJS.ProcessEnv): string {
  const state = env["XDG_STATE_HOME"];
  const folder = option === undefined
    ? join(state !== undefined && isAbsolute(state) ? state : join(homedir(), ".local/state"), "runotter/evidence")
    : resolve(option);
  if (isInside(folder, foldersOf(at))) throw new IncorrectInputError(`the evidence folder ${folder} is in the repository`);
  try {
    if (!statSync(nearest(folder)).isDirectory()) throw new Error("it is not a folder");
    accessSync(nearest(folder), constants.W_OK);
  } catch (e) {
    throw new IncorrectInputError(`the harness cannot write to the evidence folder ${folder}: ${String(e)}`);
  }
  return folder;
}

/** The search path that the harness makes. It takes nothing from its own PATH. */
export function searchPath(toolPaths: readonly string[], at: RepositoryLocation): string[] {
  for (const p of toolPaths) {
    if (!isAbsolute(p) || p.includes(delimiter)) throw new IncorrectInputError(`--tool-path ${p} is not an absolute path`);
    if (!existsSync(p) || !statSync(p).isDirectory()) throw new IncorrectInputError(`--tool-path ${p} is not a folder`);
    if (isInside(p, foldersOf(at))) throw new IncorrectInputError(`--tool-path ${p} is in the repository, which an agent can change`);
  }
  return [...new Set([...toolPaths, dirname(process.execPath), ...SYSTEM_FOLDERS])];
}

export interface CommandEnvironment {
  readonly variables: Readonly<Record<string, string>>;
  /** Values that the output must not contain. */
  readonly secrets: readonly string[];
}

export function commandEnvironment(checks: ChecksFile, own: { path: string[]; home: string; tmp: string }, env: NodeJS.ProcessEnv): CommandEnvironment {
  const given = checks.env.flatMap((name) => { const v = env[name]; return v === undefined ? [] : [[name, v] as const]; });
  return {
    variables: { ...Object.fromEntries(given), PATH: own.path.join(delimiter), HOME: own.home, TMPDIR: own.tmp },
    secrets: given.filter(([name]) => NAMES_A_SECRET.test(name)).map(([, v]) => v),
  };
}
