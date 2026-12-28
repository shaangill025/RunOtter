// @req SBX-5, SBX-9, SBX-10, RUN-2, RUN-34
import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type WorkspaceCopy, zId, zRepoPath } from "@harness/contracts";
import { GitReader, IncorrectInputError, PrivateGit } from "@harness/verification";
import { type RefusedPath, listFiles } from "./files.ts";

export { archiveOfFolder } from "./folder.ts";
export type { RefusedPath, RefusedReason } from "./files.ts";

/** The address cannot exist, so no personal data goes to the Git host. */
const AUTHOR = { name: "RunOtter agent", email: "agent@runotter.invalid" };

export interface CandidateRequest {
  /** From `SessionEnvironment.close`. After it, no process of the container can write. */
  readonly copy: WorkspaceCopy;
  readonly target_sha: string;
  readonly start_sha: string;
  /** The newest candidate commit of the log, or the start commit. The branch must be there: `resetBranch` moves it back after a crash. */
  readonly current_sha: string;
  /** The time of the event `started` of this session. A repeated request thus gives the same SHA. */
  readonly session_started_at: string;
}

export type CandidateResult =
  | {
    readonly ok: true;
    /** The current commit if no file changed (RUN-36). */
    readonly candidate_sha: string;
    /** From the start commit to the candidate commit, sorted, for the event `candidate.created`. */
    readonly changed_paths: readonly string[];
    /** For the report of the run. A `.gitignore` can hide itself, so this can name a file that the commit does not have. */
    readonly changed_ignore_files: readonly string[];
  }
  /** The run must fail with these paths. The branch did not move. */
  | { readonly ok: false; readonly refused: readonly RefusedPath[] };

/**
 * The private git data and the clean files of one run: `git/` and `worktree/` in the folder of the run. Other parts of the
 * harness can have files in the same folder, for example the lock.
 *
 * It does not lock the run, and it does not examine if a container operates. The caller must do both.
 */
export class RunWorktree {
  readonly run_id: string;
  readonly git: PrivateGit;
  /** The files of the start commit, with no git data. */
  readonly files: string;
  readonly #scratch: string;

  private constructor(folder: string, runId: string, git: PrivateGit) {
    this.run_id = runId;
    this.git = git;
    this.files = join(folder, "worktree");
    this.#scratch = join(folder, "scratch");
  }

  get branch(): string {
    return `agent/${this.run_id}`;
  }

  get #ref(): string {
    return `refs/heads/${this.branch}`;
  }

  /**
   * Copies the two commits with their history, sets the branch `agent/<run_id>` in the private folder, and writes the
   * files. The repository does not change, and a later change of it has no effect. If a part exists already, it stops:
   * use `remove` first.
   */
  static async prepare(input: { repository: string; folder: string; run_id: string; target_sha: string; start_sha: string }): Promise<RunWorktree> {
    const { folder, start_sha: start } = input, runId = zId.parse(input.run_id);
    for (const p of partsOf(folder)) if (lstatSync(p, { throwIfNoEntry: false }) !== undefined) throw new Error(`${p} exists already`);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    let reader: GitReader | undefined;
    try {
      reader = await GitReader.open(input.repository, join(folder, "git"));
      if (reader.isShallow) throw new IncorrectInputError("the history of this repository is not complete (.git/shallow); get the full history");
      await reader.requireFiles(input.target_sha);
      const files = await reader.files(start);
      const wrong = [...files.keys()].filter((p) => !zRepoPath.safeParse(p).success || p.includes("\ufffd"));
      if (wrong[0] !== undefined) throw new IncorrectInputError(`the start commit contains the path ${JSON.stringify(wrong[0])}, which a run cannot record`);
      const [collision] = await reader.collisions(start, [...files].map(([path, after]) => ({ path, change: "added", after })));
      if (collision !== undefined) throw new IncorrectInputError(`the paths ${collision.path} and ${collision.with} of the start commit can be the same file`);
      const run = new RunWorktree(folder, runId, reader.git);
      await run.git.moveRef(run.#ref, start, undefined);
      // A byte that git changes here would be a change of the agent in the candidate commit.
      run.git.keepBytes();
      await run.git.checkout(start, run.files);
      return run;
    } catch (e) {
      RunWorktree.remove(folder);
      throw e;
    } finally {
      reader?.close();
    }
  }

  /** Opens the data of a run that `prepare` completed, for example after a crash. */
  static open(input: { folder: string; run_id: string }): RunWorktree {
    return new RunWorktree(input.folder, zId.parse(input.run_id), PrivateGit.open(join(input.folder, "git")));
  }

  /** Removes the files, the git data, and thus the branch. It can be repeated, also after a stop. */
  static remove(folder: string): void {
    for (const p of partsOf(folder)) rmSync(p, { recursive: true, force: true, maxRetries: 3 });
  }

  /**
   * Moves the branch to the commit of the log. A stop between the new reference and the event `candidate.created` leaves
   * a commit that the log does not contain. The result is true if the branch moved. The volume does not change.
   * The caller must have the lock of the run.
   */
  async resetBranch(sha: string): Promise<boolean> {
    this.git.removeOldLock(this.#ref);
    const now = await this.git.readRef(this.#ref);
    if (now === sha) return false;
    await this.git.moveRef(this.#ref, sha, now);
    return true;
  }

  /** Makes the candidate commit from the archive of the stopped container, and moves the branch to it. */
  async makeCandidate(request: CandidateRequest): Promise<CandidateResult> {
    const { start_sha: start, current_sha: current } = request;
    const time = new Date(request.session_started_at);
    if (Number.isNaN(time.getTime())) throw new Error("the time of the session is not correct");
    if ((await this.git.readRef(this.#ref)) !== current) throw new Error(`the branch ${this.branch} is not at the commit ${current} of the log`);
    rmSync(this.#scratch, { recursive: true, force: true, maxRetries: 3 });
    mkdirSync(this.#scratch, { mode: 0o700 });
    try {
      const list = await listFiles(this.git, request.copy, { start, target: request.target_sha, current }, this.#scratch);
      if (list.refused.length > 0) return { ok: false, refused: list.refused };
      await this.#store(new Set([...list.entries.values()].map((e) => e.sha)), list.newContent);
      const tree = await this.git.writeTree(list.entries);
      let candidate = current;
      if (tree !== (await this.git.treeOf(current))) {
        candidate = await this.git.writeCommit({ tree, parent: current, author: AUTHOR, time, message: `Changes of the run ${this.run_id}\n` });
        await this.git.moveRef(this.#ref, candidate, current);
      }
      const changed = (await this.git.changes(start, candidate)).map((c) => c.path).sort();
      return { ok: true, candidate_sha: candidate, changed_paths: changed, changed_ignore_files: list.changed_ignore_files };
    } finally {
      rmSync(this.#scratch, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  async #store(shas: ReadonlySet<string>, contentOf: (sha: string) => Uint8Array | undefined): Promise<void> {
    const waiting = [...shas].values();
    const worker = async () => {
      for (const sha of waiting) {
        const content = contentOf(sha);
        if (content !== undefined && (await this.git.writeBlob(content)) !== sha) throw new Error("git gave a different name to the content of a file");
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
  }
}

const partsOf = (folder: string) => ["git", "worktree", "scratch"].map((n) => join(folder, n));
