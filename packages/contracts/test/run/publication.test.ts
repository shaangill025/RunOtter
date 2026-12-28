import { describe, expect, it } from "vitest";
import { type EventType, type Payload, ReplayError, planHash, rebuildRun } from "../../src/index.ts";
import { HISTORIES, type RunDriver, at, commit, hash, makeEvidence, makePlan } from "../../testing/index.ts";

const OPEN = { from: "checking", to: "pr_open", cause: "checks_passed" } as const;
const REPAIR = { from: "checking", to: "repairing", cause: "checks_failed" } as const;
const check = (candidate_sha: string, result: "passed" | "failed" = "passed", check_id = "types"): Payload<"check.result"> => ({
  check_id, candidate_sha, result, source: { type: "check", end: "exited", exit_code: result === "passed" ? 0 : 1, duration_ms: 5, output_hash: hash(check_id) },
});
const denial = (candidate_sha: string, decision_id: string): Payload<"check.result"> => ({
  check_id: `decision-${decision_id}`, candidate_sha, result: "failed", source: { type: "person", decision_id, reason: "The test is too weak." },
});
const publication = (candidate_sha: string, pr_id = "17"): Payload<"publication.completed"> => ({ pr_id, branch: "agent/0042", candidate_sha });
/** Gives the replay of the history with one more event. */
const next = <T extends EventType>(d: RunDriver, type: T, payload: Payload<T>) => () => rebuildRun([...d.log.events, d.log.make(type, payload)]);

describe("RUN-36 checks, then publication, then pr_open", () => {
  it("accepts the correct order, and each point where a crash can occur", () => {
    const d = HISTORIES.checking();
    expect(rebuildRun(d.log.events).checks.size).toBe(0);
    d.check("passed").check("passed", "tests");
    expect(rebuildRun(d.log.events)).toMatchObject({ state: "checking", checks: new Map([["types", "passed"], ["tests", "passed"]]) });
    d.proof().scan("publication");
    d.log.add("publication.completed", publication(d.candidate));
    expect(rebuildRun(d.log.events)).toMatchObject({ state: "checking", pr_id: "17" });
    d.log.add("run.state", OPEN);
    expect(rebuildRun(d.log.events)).toMatchObject({ state: "pr_open", pr_id: "17", candidate_commit: d.candidate });
  });
  it("EVT-12 refuses pr_open with a transition of the table, but with no checks or no publication", () => {
    const d = HISTORIES.checking();
    expect(next(d, "run.state", OPEN)).toThrow("no check has a result");
    d.verified();
    expect(next(d, "run.state", OPEN)).toThrow("publication.completed is necessary");
  });
  it("refuses a publication with no check, with a failed check, and for a different commit", () => {
    const d = HISTORIES.checking();
    expect(next(d, "publication.completed", publication(d.candidate))).toThrow("no check has a result");
    d.verified();
    expect(next(d, "publication.completed", publication(commit("other")))).toThrow("not the candidate commit");
    d.check("failed", "tests");
    expect(next(d, "publication.completed", publication(d.candidate))).toThrow("the check tests failed");
    expect(next(d, "run.state", OPEN)).toThrow("the check tests failed");
  });
  it("refuses a publication in each other state, and a second publication", () => {
    for (const state of ["planning", "awaiting_plan_approval", "running", "awaiting_decision", "repairing", "pr_open"] as const) {
      const d = HISTORIES[state]();
      expect(next(d, "publication.completed", publication(d.candidate || commit("x"))), state).toThrow("only possible in checking");
    }
    const d = HISTORIES.checking().verified();
    d.log.add("publication.completed", publication(d.candidate));
    expect(next(d, "publication.completed", publication(d.candidate, "18"))).toThrow("one time");
  });
  it("a failed check stays failed: a later result of the same check cannot replace it", () => {
    const d = HISTORIES.checking().check("failed");
    expect(next(d, "check.result", check(d.candidate, "passed"))).toThrow("already has a result");
  });
  it("refuses a repair when no check failed", () => {
    expect(next(HISTORIES.checking(), "run.state", REPAIR)).toThrow("no check failed");
    expect(next(HISTORIES.checking().check("passed"), "run.state", REPAIR)).toThrow("no check failed");
  });
  it("after the publication, refuses each event that could change the result", () => {
    const d = HISTORIES.checking().verified();
    d.log.add("publication.completed", publication(d.candidate));
    const plan = makePlan("0042");
    expect(next(d, "check.result", check(d.candidate, "failed", "late"))).toThrow("before the publication");
    expect(next(d, "plan.invalidated", { plan_id: plan.id, plan_hash: planHash(plan), cause: "path_outside_modules", paths: ["a"] })).toThrow("already published");
    expect(next(d, "run.state", REPAIR)).toThrow("already published");
    expect(() => { d.ask("verification"); rebuildRun(d.log.events); }).toThrow("already published");
  });
  it("after the publication, a stop or an error is still possible, and the PR stays known", () => {
    for (const [to, cause] of [["cancelled", "stop_command"], ["failed", "error"]] as const) {
      const d = HISTORIES.checking().verified();
      d.log.add("publication.completed", publication(d.candidate)).add("run.state", { from: "checking", to, cause });
      expect(rebuildRun(d.log.events)).toMatchObject({ state: to, pr_id: "17" });
    }
  });
});

describe("RUN-36 results belong to one commit and one cycle", () => {
  it("refuses a result for a different commit, and in a different state", () => {
    const d = HISTORIES.checking();
    expect(next(d, "check.result", check(commit("old")))).toThrow("different commit");
    const running = HISTORIES.running();
    expect(next(running, "check.result", check(commit("x")))).toThrow("only possible in checking");
  });
  it("refuses a new candidate after the checks started, and a session with no candidate", () => {
    const created = (sha: string) => ({ candidate_sha: sha, changed_paths: ["src/a.ts"] });
    expect(next(HISTORIES.checking().check("passed"), "candidate.created", created(commit("swapped")))).toThrow("no candidate is possible");
    const session = { to: "checking", cause: "session_ended" } as const;
    expect(next(HISTORIES.running(), "run.state", { from: "running", ...session })).toThrow("no candidate commit");
    expect(next(HISTORIES.repairing(), "run.state", { from: "repairing", ...session })).toThrow("no candidate commit");
  });
  it("a repair starts a new cycle: the earlier results do not count, also for the same commit", () => {
    const d = HISTORIES.repairing();
    const same = d.candidate;
    d.log.add("candidate.created", { candidate_sha: same, changed_paths: [] }).add("run.state", { from: "repairing", to: "checking", cause: "session_ended" });
    expect(rebuildRun(d.log.events).checks.size).toBe(0);
    expect(next(d, "publication.completed", publication(same))).toThrow("no check has a result");
    d.verified().log.add("publication.completed", publication(same)).add("run.state", OPEN);
    expect(rebuildRun(d.log.events).state).toBe("pr_open");
  });
  it("keeps the results during a decision for the verification", () => {
    const d = HISTORIES.checking().verified().ask("verification").answer("answer");
    d.log.add("publication.completed", publication(d.candidate)).add("run.state", OPEN);
    expect(rebuildRun(d.log.events).state).toBe("pr_open");
  });
  it("EVT-12 refuses evidence of a different commit or run, and a comment for a different PR", () => {
    const d = HISTORIES.checking();
    d.log.add("evidence.added", { evidence: makeEvidence("0042", { candidate_sha: d.candidate }) });
    expect(rebuildRun(d.log.events).state).toBe("checking");
    expect(next(d, "evidence.added", { evidence: makeEvidence("0042") })).toThrow("different commit");
    expect(next(d, "evidence.added", { evidence: makeEvidence("0043", { candidate_sha: d.candidate }) })).toThrow("different run");
    const comment = { comment_id: "c", pr_id: "17", author: "me", author_id: "1", author_kind: "person", updated_at: at(9), text: "x" } as const;
    expect(next(HISTORIES.pr_open(), "review.comment", comment)().state).toBe("pr_open");
    expect(next(HISTORIES.pr_open(), "review.comment", { ...comment, pr_id: "18" })).toThrow("open PR");
    expect(next(d, "review.comment", comment)).toThrow("open PR");
  });
});

describe("RUN-36 RUN-29 a denial of a person", () => {
  const denied = () => HISTORIES.checking().check("passed").ask("verification").answer("deny");
  it("blocks the publication of this commit, before and after the failed check is recorded", () => {
    const d = denied();
    expect(next(d, "publication.completed", publication(d.candidate))).toThrow("a person denied");
    expect(next(d, "run.state", OPEN)).toThrow("a person denied");
    expect(next(d, "run.state", REPAIR)).toThrow("no check failed");
    expect(rebuildRun(d.step("checks_failed").log.events).state).toBe("repairing");
  });
  it("stays valid when a later session gives the same commit, and not for a new commit", () => {
    const again = (sha: (old: string) => string) => {
      const d = denied().step("checks_failed");
      const candidate_sha = sha(d.candidate);
      d.log.add("candidate.created", { candidate_sha, changed_paths: [] }).add("run.state", { from: "repairing", to: "checking", cause: "session_ended" })
        .add("check.result", check(candidate_sha));
      d.candidate = candidate_sha;
      d.proof().scan("publication");
      return next(d, "publication.completed", publication(candidate_sha));
    };
    expect(again((old) => old)).toThrow("a person denied");
    expect(again(() => commit("new"))().pr_id).toBe("17");
  });
  it("refuses a failed check of a person who did not deny this commit", () => {
    const d = HISTORIES.checking();
    expect(next(d, "check.result", denial(d.candidate, "dec-9"))).toThrow("did not deny");
    const allowed = HISTORIES.checking().ask("verification").answer("answer");
    expect(next(allowed, "check.result", denial(allowed.candidate, "dec-1"))).toThrow("did not deny");
  });
});

describe("RUN-36 EVT-12 all orders", () => {
  const symbols = ["types passed", "types failed", "tests passed", "tests failed", "old passed", "publish", "publish old", "open", "repair"] as const;
  type Symbol = (typeof symbols)[number];

  /** The rule of RUN-36 for a history in one `checking` state, as a pattern on the text of the order. */
  function possible(order: readonly Symbol[]): boolean {
    const text = order.join(",");
    if (/\bold\b/.test(text) || /types.*types|tests.*tests/.test(text)) return false;
    const passed = /^(?:(?:types|tests) passed,){0,2}publish(?:,open)?$/;
    const checks = /^(?:(?:types|tests) (?:passed|failed)(?:,|$))*$/;
    return checks.test(text) || passed.test(text) || (text.endsWith(",repair") && text.includes("failed") && checks.test(text.slice(0, -"repair".length)));
  }

  // The proof of the criterion and the secret scan are there before each order, so also an order with no other check can be published.
  it("the replay accepts exactly the orders of the rule, for each order of one to four events", () => {
    const counts = { all: 0, opened: 0 };
    const examine = (order: readonly Symbol[]) => {
      const d = HISTORIES.checking().proof().scan("publication");
      for (const s of order) {
        const [name = "", result] = s.split(" ");
        if (s === "open") d.log.add("run.state", OPEN);
        else if (s === "repair") d.log.add("run.state", REPAIR);
        else if (name === "publish") d.log.add("publication.completed", publication(result === "old" ? commit("old") : d.candidate));
        else d.log.add("check.result", check(name === "old" ? commit("old") : d.candidate, result === "failed" ? "failed" : "passed", name));
      }
      let ok = true;
      try {
        if (rebuildRun(d.log.events).state === "pr_open") counts.opened++;
      } catch (e) {
        if (!(e instanceof ReplayError)) throw e;
        ok = false;
      }
      counts.all++;
      if (ok !== possible(order)) expect.fail(`${order.join(", ")}: the replay ${ok ? "accepts" : "refuses"} it`);
    };
    const extend = (order: readonly Symbol[]) => {
      if (order.length > 0) examine(order);
      if (order.length < 4) for (const s of symbols) extend([...order, s]);
    };
    extend([]);
    // No check: one order. One or two checks, the publication, and pr_open: two orders each.
    expect(counts).toEqual({ all: 9 + 9 ** 2 + 9 ** 3 + 9 ** 4, opened: 5 });
  });
});
