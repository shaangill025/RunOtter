import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll } from "vitest";
import type { Archive, ArchiveEntry, WorkspaceCopy } from "@harness/contracts";
import { archiveOf } from "@harness/contracts/testing";
import { SampleRepo, tempFolder } from "@harness/verification/testing";
import { type CandidateRequest, RunWorktree, archiveOfFolder } from "../../src/worktree/index.ts";

const TIME = "2027-01-04T09:00:00.500Z";
const START = {
  "a.txt": "one\n", "src/b.ts": "b\r\n", "build/kept.js": "kept", ".env": "KEY=1", ".gitignore": "build/\nnode_modules/\n*.log\n", ".gitattributes": "* filter=x text=auto\n",
  "run.sh": "#!/bin/sh\n", to: { link: "/etc/hosts" },
};
let SHARED = "";
let made: Promise<string> | undefined;

/** Each test file calls it one time. Test files can share this module. */
export function shareRun(): void {
  beforeAll(() => { SHARED = mkdtempSync(join(tmpdir(), "harness-shared-")); });
  afterAll(() => { rmSync(SHARED, { recursive: true, force: true, maxRetries: 3 }); made = undefined; });
}

export interface Run {
  readonly run: RunWorktree;
  readonly folder: string;
  readonly start: string;
  candidate(copy: Archive | WorkspaceCopy, over?: Partial<CandidateRequest>): ReturnType<RunWorktree["makeCandidate"]>;
}
export const control = (run: RunWorktree, folder: string, start: string): Run => ({
  run, folder, start,
  candidate: (copy, over = {}) => run.makeCandidate({
    copy: "archive" in copy ? copy : { archive: copy, placeholder_paths: [], masked_paths: [] }, target_sha: start, start_sha: start, current_sha: start, session_started_at: TIME, ...over,
  }),
});

/** A run with the files of START, made one time and then copied. The repository of the developer does not exist any more. */
export async function sample(): Promise<Run> {
  made ??= (async () => {
    const repo = new SampleRepo(), base = repo.commit(START);
    chmodSync(join(repo.dir, "run.sh"), 0o755);
    repo.git("add", "-f", "run.sh");
    repo.git("update-index", "--add", "--cacheinfo", `160000,${base},module`);
    repo.git("commit", "-qm", "start");
    const start = repo.git("rev-parse", "HEAD");
    await RunWorktree.prepare({ repository: repo.dir, folder: join(SHARED, "run"), run_id: "0042", target_sha: start, start_sha: start });
    return start;
  })();
  const start = await made, folder = join(tempFolder(), "run");
  cpSync(join(SHARED, "run"), folder, { recursive: true, verbatimSymlinks: true });
  return control(RunWorktree.open({ folder, run_id: "0042" }), folder, start);
}
export async function prepared(repo: SampleRepo, start: string, target = start): Promise<Run> {
  const folder = join(tempFolder(), "run");
  return control(await RunWorktree.prepare({ repository: repo.dir, folder, run_id: "0042", target_sha: target, start_sha: start }), folder, start);
}

export async function entriesOf(archive: Archive): Promise<ArchiveEntry[]> {
  const all: ArchiveEntry[] = [];
  for await (const e of archive) all.push(e);
  return all;
}
/** The archive of the start files with more or other entries. `null` removes one. */
export async function changed(r: Run, more: readonly ArchiveEntry[], removed: readonly string[] = []): Promise<Archive> {
  const paths = new Set([...removed, ...more.map((e) => e.path)]);
  return archiveOf([...(await entriesOf(archiveOfFolder(r.run.files))).filter((e) => !paths.has(e.path)), ...more]);
}
export async function succeeded(result: ReturnType<RunWorktree["makeCandidate"]>) {
  const r = await result;
  if (!r.ok) throw new Error(`refused: ${JSON.stringify(r.refused)}`);
  return r;
}
export const paths = async (r: Run, commit: string) => [...(await r.run.git.entries(commit)).keys()].sort();
export const textAt = async (r: Run, commit: string, path: string) => (await r.run.git.blob((await r.run.git.entries(commit)).get(path)?.sha ?? "")).toString();
export const branchOf = (r: Run) => r.run.git.readRef("refs/heads/agent/0042");

/** Only a test uses it: the methods of `PrivateGit` do not give the text of a commit. */
export const execGit = (r: Run, ...args: string[]) => Promise.resolve(execFileSync("git", args, { encoding: "utf8", env: { PATH: process.env["PATH"], GIT_DIR: r.run.git.dir } }));
