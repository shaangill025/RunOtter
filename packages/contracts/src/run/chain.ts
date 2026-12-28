// @req RUN-25, RUN-26, RUN-27, RUN-28, RUN-33
import { type RunState, isEndState } from "./states.ts";

/** One run of a chain, in the order of the start of the runs. */
export interface ChainRun {
  run_id: string;
  parent_run_id?: string;
  state: RunState;
  target_commit: string;
  start_commit: string;
  candidate_commit?: string;
}

/** A run that waits can write again after the decision, so it keeps the branch. */
export function holdsBranch(state: RunState): boolean {
  return !isEndState(state) && state !== "pr_open";
}

export type ChildResult =
  | { ok: true; parent_run_id: string; target_commit: string; start_commit: string }
  | { ok: false; reason: "no-open-pr" | "branch-in-use" | "not-newest-parent" | "depth-limit" };

function depthOf(chain: readonly ChainRun[], run: ChainRun): number {
  let depth = 0;
  let current: ChainRun | undefined = run;
  while (current?.parent_run_id !== undefined) {
    const parent: string = current.parent_run_id;
    current = chain.find((r) => r.run_id === parent);
    depth++;
    if (depth > chain.length) throw new Error("the chain contains a cycle");
  }
  return depth;
}

/** The start data of a child run of `parentId`, or the reason why it cannot start. */
export function startChild(chain: readonly ChainRun[], parentId: string, depthLimit: number): ChildResult {
  if (chain.some((r) => holdsBranch(r.state))) return { ok: false, reason: "branch-in-use" };
  const newest = chain.findLast((r) => r.state === "pr_open");
  if (newest?.candidate_commit === undefined) return { ok: false, reason: "no-open-pr" };
  if (newest.run_id !== parentId) return { ok: false, reason: "not-newest-parent" };
  if (depthOf(chain, newest) + 1 > depthLimit) return { ok: false, reason: "depth-limit" };
  return { ok: true, parent_run_id: newest.run_id, target_commit: newest.target_commit, start_commit: newest.candidate_commit };
}

/** The runs that change when a person ends the PR. The state machine gives `merged`, `closed`, or `cancelled` for each. */
export function runsToEnd(chain: readonly ChainRun[]): string[] {
  return chain.filter((r) => !isEndState(r.state)).map((r) => r.run_id);
}

/** The commit for the local branch after a child run that did not get to `pr_open`. */
export function branchResetCommit(run: ChainRun): string | undefined {
  return run.parent_run_id !== undefined && (run.state === "failed" || run.state === "cancelled") ? run.start_commit : undefined;
}

/** Only an event of a person can start a run. */
export function canStartRun(author: "person" | "agent"): boolean {
  return author === "person";
}
