// @req VER-1, VER-2, VER-5, VER-12, POL-22, RUN-14, RUN-28
import { type Archive, type ArchiveEntry, type ChecksFile, type Task, exclusionOf, reservedCheckIds, zId, zRepoPath } from "@harness/contracts";
import { CHECKS_PATH, VERIFY_FOLDER, readChecks } from "../checks-file.ts";
import { IncorrectInputError } from "../errors.ts";
import type { GitReader } from "../git.ts";
import { PrivateGit, type TreeEntry, isSubmodule } from "../private-git.ts";

export type Entries = ReadonlyMap<string, TreeEntry>;

/**
 * The functions of M1 name the class `GitReader`, but they use only these three methods. A run has only its private
 * folder, which has the same methods. The type of the parameter shows that they agree.
 */
export const asReader = (git: Pick<GitReader, "blob" | "collisions" | "entry">): GitReader => git as GitReader;

/** Opens the private folder of the run, and makes sure that it has each commit. */
export async function openCommits(folder: string, commits: readonly string[]): Promise<PrivateGit> {
  const git = PrivateGit.open(folder);
  for (const c of commits) if (!(await git.isCommit(c))) throw new IncorrectInputError(`${c} is not a commit in the private folder of the run`);
  return git;
}

/** The file `checks.yaml` of the target commit. The one of the candidate commit has no effect. */
export async function readRunChecks(git: PrivateGit, target: string): Promise<ChecksFile> {
  const checks = await readChecks(asReader(git), target);
  if (checks === undefined) throw new IncorrectInputError(`the target commit ${target} has no ${CHECKS_PATH}`);
  return checks;
}

/**
 * Why a run cannot use this file for this task. The agent cannot correct these errors, because the file is protected.
 * Thus the start of a run must examine them too, before the first model call.
 */
export function runCheckErrors(checks: ChecksFile, task: Task): string[] {
  const errors = reservedCheckIds(checks).map((id) => `the check ID ${id} has a prefix of the harness`);
  const scripts = [...checks.verify, ...checks.modules.flatMap((m) => m.verify)];
  for (const id of [...checks.setup.map((s) => `setup-${s.id}`), ...scripts.map((s) => `verify-${s.id}`)])
    if (!zId.safeParse(id).success) errors.push(`the ID ${id} is too long for a result of a run`);
  // The container gets no content of an excluded file, and an empty script of a shell ends with code 0.
  for (const s of scripts) if (maskOf(`${VERIFY_FOLDER}/${s.script}`) !== undefined) errors.push(`the verify script ${s.script} has a name whose content a container never gets`);
  for (const [n, { proof }] of task.criteria.entries()) {
    if (proof.type === "verify" && !scripts.some((s) => s.id === proof.script)) errors.push(`the criterion ${n} names the verify script ${proof.script}, which ${CHECKS_PATH} does not contain`);
    // A task names only the file of the test, so with two commands the harness would have to guess.
    if ((proof.type === "red-green" || proof.type === "test") && checks.proofs.length !== 1)
      errors.push(`the criterion ${n} needs a test, and for this ${CHECKS_PATH} must have exactly one command in proofs. It has ${checks.proofs.length}`);
  }
  return errors;
}

const isExcluded = (path: string) => exclusionOf({ status: "resolved", location: "worktree", path }, false) !== undefined;

/**
 * The path that is empty in the container for this file, or undefined (VER-2). It is the highest folder of which each file
 * is excluded, for example `.harness/tasks`. A finding of the secret scan is not a cause here: a person permitted it.
 */
export function maskOf(path: string): string | undefined {
  const parts = path.split("/");
  const folder = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/")).find((p) => isExcluded(p) && isExcluded(`${p}/_`));
  return folder ?? (isExcluded(path) ? path : undefined);
}

/** From the commit only, so a repeated call gives the same list. Each path also names all paths below it. */
export const maskedPaths = (entries: Entries): string[] => [...new Set([...entries.keys()].flatMap((p) => maskOf(p) ?? []))].sort();

/** The files of the target commit with one file of the candidate commit (RUN-14). An entry that prevents the path is absent. */
export function withFile(target: Entries, path: string, entry: TreeEntry): Entries {
  const all = new Map([...target].filter(([p]) => p !== path && !p.startsWith(`${path}/`) && !path.startsWith(`${p}/`)));
  return all.set(path, entry);
}

/** The number of git processes at one time. Each one gives the exact bytes of one file. */
const READERS = 8;

/**
 * The files as data. Nothing is written to a folder of the host: on macOS, two names can become one file. The content of
 * an excluded file is not in the archive, so no mount of the container is necessary to hide it. A link stays a link.
 */
export async function* archiveOfEntries(git: PrivateGit, entries: Entries): Archive {
  const folders = new Set<string>();
  const waiting: Promise<ArchiveEntry>[] = [];
  for (const [path, entry] of entries) {
    // git gives a name that is not UTF-8 with this character. The container would get a different file.
    if (!zRepoPath.safeParse(path).success || path.includes("\ufffd")) throw new IncorrectInputError(`the commit contains the path ${JSON.stringify(path)}, which a run cannot use`);
    const mask = maskOf(path);
    const folder = mask !== undefined && mask !== path ? mask : isSubmodule(entry) ? path : undefined;
    if (folder !== undefined && folders.has(folder)) continue;
    if (folder !== undefined) folders.add(folder);
    const next = folder !== undefined ? Promise.resolve<ArchiveEntry>({ type: "folder", path: folder }) : read(git, path, entry, mask !== undefined);
    // The consumer can stop before it comes to this entry. It gets each other error from the promise itself.
    next.catch(() => undefined);
    waiting.push(next);
    const [first] = waiting;
    if (waiting.length >= READERS && first !== undefined) {
      yield await first;
      void waiting.shift();
    }
  }
  for (const w of waiting) yield await w;
}

async function read(git: PrivateGit, path: string, entry: TreeEntry, isMasked: boolean): Promise<ArchiveEntry> {
  if (isMasked) return { type: "file", path, executable: false, content: new Uint8Array() };
  const content = await git.blob(entry.sha);
  if (entry.mode !== "120000") return { type: "file", path, executable: entry.mode === "100755", content };
  const target = content.toString("utf8");
  if (!Buffer.from(target).equals(content)) throw new IncorrectInputError(`the target of the link ${path} is not UTF-8`);
  return { type: "link", path, target };
}

/**
 * The folder of the verify scripts in the target commit. The names are relative to this folder. A credential in it is
 * empty too: a test can read each file of the container.
 */
export async function* archiveOfScripts(git: PrivateGit, target: Entries): Archive {
  const own = new Map([...target].filter(([p]) => p.startsWith(`${VERIFY_FOLDER}/`)));
  for await (const e of archiveOfEntries(git, own)) if (e.path !== VERIFY_FOLDER) yield { ...e, path: e.path.slice(VERIFY_FOLDER.length + 1) };
}
