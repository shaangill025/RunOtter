import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  RUN_STATES, ReplayError, type RunEvent, SchemaVersionError, activeMilliseconds, isEndState, isWithinLimit, planHash, rebuildRun,
  recordDigest,
} from "../../src/index.ts";
import { CHANGED_TASK, HISTORIES, RunDriver, RunLog, START, TASK, commit, hash, makePlan, makeQuestion } from "../../testing/index.ts";
import { seeded } from "../seed.ts";

const json = (events: readonly RunEvent[]): unknown[] => JSON.parse(JSON.stringify(events)) as unknown[];
const reserve = (id: string, amount = "1000") =>
  ["budget.reserved", { reservation_id: id, call_id: `call-${id}`, amount_microusd: amount, price_list_version: "1" }] as const;
const settle = (id: string, amount: string, released: string, certain = true) =>
  ["budget.settled", { reservation_id: id, amount_microusd: amount, released_microusd: released, certain, price_list_version: "1" }] as const;
const release = (id: string, amount: string) => ["budget.released", { reservation_id: id, amount_microusd: amount }] as const;

describe("EVT-9 the state from the events only", () => {
  it.each(RUN_STATES)("builds the state %s, also from the stored text", (state) => {
    const { log } = HISTORIES[state]();
    const snapshot = rebuildRun(json(log.events));
    expect(snapshot.state).toBe(state);
    expect(snapshot).toEqual(rebuildRun(log.events));
    expect(snapshot).toMatchObject({ run_id: "0042", org_id: "my-co", last_seq: log.events.length, finalized: false });
  });

  it("agrees with the history for generated runs, at each point where a crash can occur", async () => {
    await fc.assert(
      fc.property(fc.array(fc.nat(1000), { maxLength: 25 }), fc.constantFrom(0 as const, 1 as const), (choices, tier) => {
        const driver = new RunDriver({ tier });
        for (const n of choices) {
          if (isEndState(driver.state)) break;
          if (driver.state === "awaiting_decision") {
            driver.answer((["answer", "deny", "expire", "answer"] as const)[n % 4] ?? "answer");
            continue;
          }
          // End causes are less frequent, so that the histories become long.
          const causes = driver.causes();
          const go = causes.filter((c) => !["limit_reached", "error", "stop_command", "pr_merged", "pr_closed", "plan_refused"].includes(c));
          const cause = (n % 10 === 0 || go.length === 0 ? causes : go)[n % (n % 10 === 0 || go.length === 0 ? causes : go).length];
          if (cause === undefined) break;
          if (cause === "decision_requested")
            driver.ask(driver.state === "checking" ? "verification" : n % 3 === 0 ? "permission" : "question", n % 5 === 0);
          else driver.step(cause);
        }
        const { events } = driver.log;
        expect(rebuildRun(events).state).toBe(driver.state);
        for (let n = 1; n < events.length; n++) expect(rebuildRun(events.slice(0, n)).last_seq).toBe(n);
      }),
      seeded(200),
    );
  });

  it("keeps the newest plan, the counters, the task, and the candidate", () => {
    const d = new RunDriver()
      .steps("started", "prepared", "plan_proposed", "plan_revision_requested", "plan_proposed", "plan_approved")
      .ask("question").answer("answer")
      .steps("session_ended", "checks_failed", "session_ended", "checks_failed", "session_ended");
    const s = rebuildRun(d.log.events);
    expect(s.plans.map((p) => p.id)).toEqual(["0042-p1", "0042-p2"]);
    expect(s.approved_plan_id).toBe("0042-p2");
    expect(s.counters).toEqual({ plan_revisions: 1, repair_cycles: 2, questions: 1 });
    expect(s.task).toEqual(TASK);
    expect(s.pending).toBeUndefined();
    expect(s.candidate_commit).toBeDefined();
  });

  it("RUN-18 a changed task makes the approval not valid, and the new plan is for the new task", () => {
    const d = HISTORIES.running().ask("question").answer("task");
    const s = rebuildRun(d.log.events);
    expect(s).toMatchObject({ state: "planning", task: CHANGED_TASK, counters: { plan_revisions: 1 } });
    expect(s.approved_plan_id).toBeUndefined();
    const old = makePlan("0042", 2, TASK);
    expect(() => rebuildRun([...d.log.events, d.log.make("plan.proposed", { plan: old, plan_hash: planHash(old) })])).toThrow("different task");
    expect(rebuildRun(d.steps("plan_proposed", "plan_approved").log.events)).toMatchObject({ state: "running", approved_plan_id: "0042-p2" });
  });
  it("RUN-18 a changed path outside the modules sends the run from checking to planning", () => {
    const d = HISTORIES.checking();
    const without = [...d.log.events, d.log.make("run.state", { from: "checking", to: "planning", cause: "approval_invalid" })];
    expect(() => rebuildRun(without)).toThrow("plan.invalidated");
    expect(rebuildRun(d.steps("approval_invalid").log.events)).toMatchObject({ state: "planning", counters: { plan_revisions: 1 } });
  });
});

describe("EVT-8 EVT-9 histories that are not possible", () => {
  it("refuses each history with an absent, repeated, or exchanged event", async () => {
    const { events } = HISTORIES.merged().log;
    await fc.assert(
      fc.property(fc.nat(events.length - 2), (i) => {
        const a = events[i];
        const b = events[i + 1];
        if (a === undefined || b === undefined) return;
        expect(() => rebuildRun(events.toSpliced(i, 1))).toThrow(ReplayError);
        expect(() => rebuildRun(events.toSpliced(i, 0, a))).toThrow(ReplayError);
        expect(() => rebuildRun(events.toSpliced(i, 2, b, a))).toThrow(ReplayError);
      }),
      seeded(100),
    );
  });
  it("refuses a state change without the record that permits it", () => {
    const { log } = HISTORIES.awaiting_plan_approval();
    const approve = log.make("run.state", { from: "awaiting_plan_approval", to: "running", cause: "plan_approved" });
    expect(() => rebuildRun([...log.events, approve])).toThrow("not approved");
    const p = HISTORIES.preparing().log;
    expect(() => rebuildRun([...p.events, p.make("run.state", { from: "preparing", to: "planning", cause: "prepared" })])).toThrow("config.recorded");
  });
  it("refuses an incorrect start state, an incorrect result, and a transition that is not in the table", () => {
    const { log } = HISTORIES.running();
    const after = (payload: object) => () => rebuildRun([...log.events, log.make("run.state", payload as never)]);
    expect(after({ from: "planning", to: "awaiting_plan_approval", cause: "plan_proposed" })).toThrow("the run is in running");
    expect(after({ from: "running", to: "pr_open", cause: "session_ended" })).toThrow("leads from running to checking");
    expect(after({ from: "running", to: "merged", cause: "checks_passed" })).toThrow("not permitted");
  });
  it("refuses an approval of an older plan or of a changed plan", () => {
    const { log } = new RunDriver().steps("started", "prepared", "plan_proposed", "plan_revision_requested", "plan_proposed");
    const old = makePlan("0042", 1);
    expect(() => rebuildRun([...log.events, log.make("plan.approved", { plan_id: old.id, plan_hash: planHash(old) })])).toThrow("newest plan");
    expect(() => rebuildRun([...log.events, log.make("plan.approved", { plan_id: "0042-p2", plan_hash: hash("x") })])).toThrow("newest plan");
  });
  it("refuses a second pending decision, and a resolution for a different decision", () => {
    const { log } = HISTORIES.awaiting_decision();
    expect(() => rebuildRun([...log.events, log.make("decision.resolved", { decision_id: "dec-9", kind: "question", result: "expired" })])).toThrow("pending");
    const d = HISTORIES.running();
    d.log.add("decision.requested", { decision: makeQuestion("0042") });
    const again = d.log.make("decision.requested", { decision: makeQuestion("0042", { id: "dec-2" }) });
    expect(() => rebuildRun([...d.log.events, again])).toThrow("already waits");
  });
  it("refuses an event of a different run, and a version that is not known", () => {
    const { log } = HISTORIES.running();
    expect(() => rebuildRun([...log.events, log.make("action.completed", { action_digest: hash("a"), duration_ms: 1 }, { run_id: "0043" })])).toThrow("different run");
    const newer = json(log.events) as { envelope: { schema_version: number } }[];
    if (newer[3]) newer[3].envelope.schema_version = 2;
    expect(() => rebuildRun(newer)).toThrow(SchemaVersionError);
    expect(() => rebuildRun([])).toThrow(ReplayError);
    expect(() => rebuildRun(log.events.slice(1))).toThrow(ReplayError);
  });
});

describe("EVT-11 configuration hash", () => {
  it("is absent before config.recorded and necessary after it", () => {
    const p = HISTORIES.preparing().log;
    expect(p.events.every((e) => e.envelope.config_hash === undefined)).toBe(true);
    const r = HISTORIES.running().log;
    const session = { event: "started", phase: "running", session_id: "s" } as const;
    const { config_hash, ...envelope } = r.make("engine.session", session).envelope;
    expect(config_hash).toBeDefined();
    expect(() => rebuildRun([...r.events, { envelope, payload: session }])).toThrow("config_hash");
    expect(() => rebuildRun([...p.events, p.make("engine.session", session, { config_hash: hash("x") })])).toThrow("config_hash");
  });
});

describe("EVT-10 end of a run", () => {
  it.each(["planned", "merged", "closed", "failed", "cancelled"] as const)("%s: accepts run.finalized with the correct digest", (state) => {
    const { log } = HISTORIES[state]();
    expect(rebuildRun(json(log.finalize().events)).finalized).toBe(true);
  });
  it("refuses an incorrect digest, count, or end state, and an end that is too early", () => {
    const { log } = HISTORIES.merged();
    const good = { end_state: "merged" as const, digest: recordDigest(log.events), event_count: log.events.length };
    for (const bad of [{ digest: hash("x") }, { event_count: 1 }, { end_state: "closed" as const }])
      expect(() => rebuildRun([...log.events, log.make("run.finalized", { ...good, ...bad })])).toThrow(ReplayError);
    const open = HISTORIES.running().log;
    expect(() => rebuildRun([...open.events, open.make("run.finalized", { end_state: "failed", digest: recordDigest(open.events), event_count: open.events.length })])).toThrow(ReplayError);
  });
  it("refuses run.finalized while a reservation is open", () => {
    const d = HISTORIES.running();
    d.log.add(...reserve("r1"));
    d.step("stop_command");
    expect(() => rebuildRun(d.log.finalize().events)).toThrow("a reservation is open");
  });
  it("after run.finalized, accepts only outcome and budget.reconciled", () => {
    const d = HISTORIES.running();
    d.log.add(...reserve("r1")).add(...settle("r1", "1000", "0", false));
    const settled_event_id = d.log.events.at(-1)?.envelope.id ?? "";
    d.steps("session_ended", "checks_passed", "pr_merged");
    d.log.finalize().add("outcome", { outcome: "defect" })
      .add("budget.reconciled", { settled_event_id, difference_microusd: "-400", price_list_version: "1" });
    expect(rebuildRun(d.log.events)).toMatchObject({ state: "merged", finalized: true, settled_cost: 600n });
    expect(() => rebuildRun([...d.log.events, d.log.make("run.state", { from: "merged", to: "failed", cause: "error" })])).toThrow("after run.finalized");
  });
  it("RUN-21 refuses an outcome for a run that is not merged", () => {
    const { log } = HISTORIES.closed();
    expect(() => rebuildRun(log.finalize().add("outcome", { outcome: "defect" }).events)).toThrow("merged");
  });
});

describe("GW-9 money in the replay", () => {
  it("keeps the open reservations and the settled cost", () => {
    const { log } = HISTORIES.running();
    log.add(...reserve("a")).add(...reserve("b")).add(...reserve("c")).add(...settle("a", "250", "750")).add(...release("b", "1000"));
    const s = rebuildRun(log.events);
    expect([...s.open_reservations]).toEqual([["c", 1000n]]);
    expect(s.settled_cost).toBe(250n);
  });
  it("refuses amounts that do not agree with the reservation, and a second settlement", () => {
    const { log } = HISTORIES.running();
    log.add(...reserve("a"));
    for (const bad of [settle("a", "250", "700"), settle("a", "250", "800"), settle("z", "1", "0"), settle("a", "2000", "1")])
      expect(() => rebuildRun([...log.events, log.make(...bad)])).toThrow(ReplayError);
    for (const bad of [release("a", "999"), release("a", "1001")]) expect(() => rebuildRun([...log.events, log.make(...bad)])).toThrow(ReplayError);
    log.add(...settle("a", "250", "750"));
    expect(() => rebuildRun([...log.events, log.make(...settle("a", "250", "750"))])).toThrow("not open");
  });
  it("shows a cost above the reservation, and does not hide it", () => {
    const { log } = HISTORIES.running();
    expect(rebuildRun(log.add(...reserve("a")).add(...settle("a", "1200", "0")).events).settled_cost).toBe(1200n);
  });
});

describe("GW-9 EVT-12 reconciliation in the replay", () => {
  const reconcile = (settled_event_id: string, difference_microusd: string) =>
    ["budget.reconciled", { settled_event_id, difference_microusd, price_list_version: "1" }] as const;
  /** A run with one uncertain settlement of 1000 and one certain settlement of 250. */
  function settled() {
    const { log } = HISTORIES.running();
    log.add(...reserve("a")).add(...settle("a", "1000", "0", false));
    const uncertain = log.events.at(-1)?.envelope.id ?? "";
    log.add(...reserve("b")).add(...settle("b", "250", "750"));
    return { log, uncertain, certain: log.events.at(-1)?.envelope.id ?? "" };
  }
  const after = (log: RunLog, ...e: ReturnType<typeof reconcile>) => rebuildRun([...log.events, log.make(...e)]);

  it("corrects an uncertain settlement one time", () => {
    const { log, uncertain } = settled();
    expect(rebuildRun(log.events)).toMatchObject({ settled_cost: 1250n, uncertain_settlements: new Map([[uncertain, 1000n]]) });
    log.add(...reconcile(uncertain, "-400"));
    expect(rebuildRun(log.events)).toMatchObject({ settled_cost: 850n, uncertain_settlements: new Map() });
    expect(() => after(log, ...reconcile(uncertain, "-400"))).toThrow("still open");
    expect(() => after(log, ...reconcile(uncertain, "0"))).toThrow("still open");
  });
  it("accepts a difference of zero, a cost of zero, and a cost above the reservation", () => {
    for (const [difference, cost] of [["0", 1250n], ["-1000", 250n], ["500", 1750n]] as const) {
      const { log, uncertain } = settled();
      expect(after(log, ...reconcile(uncertain, difference)).settled_cost).toBe(cost);
    }
  });
  it("refuses a cost below zero for this settlement, also if the total of the run stays positive", () => {
    const { log, uncertain } = settled();
    expect(() => after(log, ...reconcile(uncertain, "-1001"))).toThrow("below zero");
  });
  it("refuses a certain settlement, an event of a different type, and an event of a different run", () => {
    const { log, certain } = settled();
    const other = new RunDriver({}, "0043").steps("started", "prepared").log.add(...reserve("a")).add(...settle("a", "1000", "0", false));
    for (const id of [certain, log.events[0]?.envelope.id ?? "", other.events.at(-1)?.envelope.id ?? "", "evt-unknown"])
      expect(() => after(log, ...reconcile(id, "-1"))).toThrow("does not name");
  });
  it("refuses a reconciliation before its settlement", () => {
    const { log } = HISTORIES.running();
    log.add(...reserve("a"));
    const next = `evt-0042-${log.events.length + 2}`;
    log.add(...reconcile(next, "-1")).add(...settle("a", "1000", "0", false));
    expect(log.events.at(-1)?.envelope.id).toBe(next);
    expect(() => rebuildRun(log.events)).toThrow("does not name");
  });
  it("refuses the correction of a run that never settled an amount, after run.finalized", () => {
    const { log } = HISTORIES.merged();
    log.finalize();
    expect(() => after(log, ...reconcile("evt-0042-1", "100"))).toThrow("does not name");
  });
  it("refuses an uncertain settlement that is not the full reservation, a second use of a reservation ID, and a second use of an event ID", () => {
    const { log } = HISTORIES.running();
    log.add(...reserve("a"));
    expect(() => rebuildRun([...log.events, log.make(...settle("a", "1200", "0", false))])).toThrow("full reservation");
    log.add(...settle("a", "250", "750"));
    expect(() => rebuildRun([...log.events, log.make(...reserve("a"))])).toThrow("used before");
    const id = log.events[0]?.envelope.id;
    expect(() => rebuildRun([...log.events, log.make(...reserve("b"), { id })])).toThrow("event ID was used before");
  });
  it("for generated histories, the settled cost is the sum of the corrected settlements", async () => {
    const call = fc.record({
      amount: fc.bigInt({ min: 0n, max: 10n ** 12n }), certain: fc.boolean(), part: fc.integer({ min: 0, max: 100 }),
      actual: fc.option(fc.bigInt({ min: 0n, max: 2n * 10n ** 12n }), { nil: undefined }),
    });
    await fc.assert(
      fc.property(fc.array(call, { maxLength: 15 }), fc.boolean(), (calls, atEnd) => {
        const d = HISTORIES.running();
        const late: (() => void)[] = [];
        let expected = 0n;
        let open = 0;
        for (const [i, c] of calls.entries()) {
          const cost = c.certain ? (c.amount * BigInt(c.part)) / 100n : c.amount;
          d.log.add(...reserve(`r${i}`, c.amount.toString())).add(...settle(`r${i}`, cost.toString(), (c.amount - cost).toString(), c.certain));
          const id = d.log.events.at(-1)?.envelope.id ?? "";
          const { actual } = c;
          if (c.certain || actual === undefined) {
            expected += cost;
            if (!c.certain) open++;
            continue;
          }
          expected += actual;
          const correct = () => void d.log.add(...reconcile(id, (actual - c.amount).toString()));
          if (atEnd) late.push(correct);
          else correct();
        }
        if (atEnd) {
          d.step("stop_command");
          d.log.finalize();
          for (const correct of late.reverse()) correct();
        }
        const s = rebuildRun(d.log.events);
        expect(s.settled_cost).toBe(expected);
        expect(s.uncertain_settlements.size).toBe(open);
      }),
      seeded(200),
    );
  });
});

describe("limits", () => {
  it("POL-7 a counter can get to its limit, but not above it", () => {
    expect([0, 1, 2, 3].filter((used) => isWithinLimit(used, 3))).toEqual([0, 1, 2]);
    expect(isWithinLimit(0, 0)).toBe(false);
  });
  it("RUN-19 a wait for a person does not count", () => {
    const m = 60_000;
    const waiting = HISTORIES.awaiting_plan_approval().log; // started at 1, waits from 3
    expect(activeMilliseconds(waiting.events, START + 500 * m)).toBe(2 * m);
    const running = HISTORIES.running().log; // runs again from 4
    expect(activeMilliseconds(running.events, START + 14 * m)).toBe(12 * m);
    expect(activeMilliseconds(new RunLog().created().events, START + 9 * m)).toBe(0);
    expect(commit("x")).toHaveLength(40);
  });
});
