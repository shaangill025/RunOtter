import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type ChainRun, RUN_STATES, branchResetCommit, canStartRun, holdsBranch, isEndState, runsToEnd, startChild, transition,
} from "../../src/index.ts";
import { commit } from "../../testing/index.ts";
import { seeded } from "../seed.ts";

const run = (n: number, state: ChainRun["state"], parent?: number): ChainRun => ({
  run_id: `r${n}`,
  ...(parent === undefined ? {} : { parent_run_id: `r${parent}` }),
  state,
  target_commit: commit("target"),
  start_commit: parent === undefined ? commit("target") : commit(`c${parent}`),
  candidate_commit: commit(`c${n}`),
});

describe("chains of runs", () => {
  it("RUN-28 a child starts at the candidate of its parent and keeps the target commit of the chain", () => {
    expect(startChild([run(1, "pr_open"), run(2, "pr_open", 1)], "r2", 3)).toEqual({
      ok: true, parent_run_id: "r2", target_commit: commit("target"), start_commit: commit("c2"),
    });
  });
  it("RUN-25 refuses a second run on the branch in each state that can write or waits", () => {
    for (const state of RUN_STATES) {
      const r = startChild([run(1, "pr_open"), run(2, state, 1)], "r1", 3);
      if (holdsBranch(state)) expect(r, state).toEqual({ ok: false, reason: "branch-in-use" });
    }
    expect(RUN_STATES.filter((s) => !holdsBranch(s))).toEqual(["pr_open", "planned", "merged", "closed", "failed", "cancelled"]);
  });
  it("RUN-33 the parent is the newest run in pr_open, also after a child that failed", () => {
    const chain = [run(1, "pr_open"), run(2, "pr_open", 1), run(3, "failed", 2)];
    expect(startChild(chain, "r2", 3)).toMatchObject({ ok: true, start_commit: commit("c2") });
    expect(startChild(chain, "r1", 3)).toEqual({ ok: false, reason: "not-newest-parent" });
    expect(startChild(chain, "r3", 3)).toEqual({ ok: false, reason: "not-newest-parent" });
    expect(startChild([run(1, "planned")], "r1", 3)).toEqual({ ok: false, reason: "no-open-pr" });
  });
  it("RUN-33 the branch goes back to the start commit after a child that failed or stopped", () => {
    expect(branchResetCommit(run(2, "failed", 1))).toBe(commit("c1"));
    expect(branchResetCommit(run(2, "cancelled", 1))).toBe(commit("c1"));
    expect(branchResetCommit(run(2, "pr_open", 1))).toBeUndefined();
    expect(branchResetCommit(run(1, "failed"))).toBeUndefined();
  });
  it("RUN-26 the depth has a limit, and a failed child does not use it", () => {
    const chain = [run(1, "pr_open"), run(2, "pr_open", 1), run(3, "failed", 2), run(4, "failed", 2)];
    expect(startChild(chain, "r2", 2)).toMatchObject({ ok: true });
    expect(startChild(chain, "r2", 1)).toEqual({ ok: false, reason: "depth-limit" });
    expect(startChild([run(1, "pr_open")], "r1", 0)).toEqual({ ok: false, reason: "depth-limit" });
  });
  it("RUN-28 the end of the PR ends each run: pr_open as the PR, others cancelled, end states unchanged", async () => {
    await fc.assert(
      fc.property(fc.array(fc.constantFrom(...RUN_STATES), { minLength: 1, maxLength: 8 }), fc.constantFrom("pr_merged" as const, "pr_closed" as const), (states, cause) => {
        const chain = states.map((s, i) => run(i, s, i === 0 ? undefined : i - 1));
        const changed = new Set(runsToEnd(chain));
        for (const r of chain) {
          expect(changed.has(r.run_id)).toBe(!isEndState(r.state));
          if (!changed.has(r.run_id)) continue;
          const result = transition({ state: r.state, tier: 1 }, cause);
          expect(result).toEqual({ ok: true, to: r.state !== "pr_open" ? "cancelled" : cause === "pr_merged" ? "merged" : "closed" });
        }
      }),
      seeded(),
    );
  });
  it("RUN-27 only a person can start a run", () => {
    expect(canStartRun("person")).toBe(true);
    expect(canStartRun("agent")).toBe(false);
  });
});
