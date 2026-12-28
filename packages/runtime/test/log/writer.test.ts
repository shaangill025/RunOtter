import { describe, expect, it } from "vitest";
import { type BudgetEvent, type Payload, type RunEvent, type StoragePort, manifestHash, planHash, rebuildRun } from "@harness/contracts";
import { EventListStorage, HISTORIES, type JournalSubject, MANIFEST, RunLog, budgetJournalSuite, hash, makeInit, runSuite } from "@harness/contracts/testing";
import { LogBudgetJournal } from "../../src/log/journal.ts";
import { Redactor } from "../../src/log/redaction.ts";
import { EventLog, type NewEvent } from "../../src/log/writer.ts";
import { fastLog } from "./files.ts";
import { PAIRS } from "./pairs.ts";

const completed = (n: number): NewEvent => ({ type: "action.completed", payload: { action_digest: hash("a"), duration_ms: n } });
const move = (from: string, to: string, cause: string): NewEvent => ({ type: "run.state", payload: { from, to, cause } as Payload<"run.state"> });
const WHO = { team_id: "core", actor_id: "me", agent_id: "agent-me-own-loop" };

/** A different process writes between the read and the append, for this number of times. */
function disturbed(times: number) {
  const storage = new EventListStorage();
  let left = times;
  const between: StoragePort = {
    append: async (events) => {
      if (left-- > 0) {
        const n = (await storage.readRun("my-co", "0042")).length;
        await storage.append([new RunLog().created().make("action.completed", { action_digest: hash("b"), duration_ms: n }, { id: `other-${n}`, seq: n + 1 })]);
      }
      return storage.append(events);
    },
    readRun: (o, r) => storage.readRun(o, r), listRuns: (o) => storage.listRuns(o), readShared: (o, t) => storage.readShared(o, t),
  };
  return { storage, log: new EventLog({ storage: between, redactor: new Redactor(), org_id: "my-co" }) };
}

describe("the writer of a run", () => {
  it("EVT-8 ORG-1 gives the number, the scope, and the person who started the run", async () => {
    const { log } = fastLog();
    const run = log.run("0042");
    expect(await run.read()).toBeUndefined();
    expect(await run.append("a", () => [completed(1)])).toEqual({ ok: false, reason: "unknown-run" });
    const made = await run.create("start", { ...WHO, init: makeInit() });
    expect(made).toMatchObject({ ok: true, repeated: false, first: { envelope: { seq: 1, scope: "run", org_id: "my-co", run_id: "0042", ...WHO, idempotency_key: "start" } } });
    await run.append("a", () => [completed(1), { ...completed(2), actor_id: "other" }]);
    const { events } = (await run.read()) ?? { events: [] };
    expect(events.map((e) => [e.envelope.seq, e.envelope.actor_id, e.envelope.agent_id])).toEqual([[1, "me", WHO.agent_id], [2, "me", WHO.agent_id], [3, "other", WHO.agent_id]]);
    expect(events.every((e) => e.envelope.config_hash === undefined)).toBe(true);
  });

  it("RUN-12 a repeated operation has one effect, also if a different event came between", async () => {
    const { log } = fastLog();
    const run = log.run("0042");
    await run.create("start", { ...WHO, init: makeInit() });
    expect(await run.create("start", { ...WHO, init: makeInit() })).toMatchObject({ ok: true, repeated: true });
    expect(await run.create("different", { ...WHO, init: makeInit() })).toEqual({ ok: false, reason: "run-exists" });
    const first = await run.append("a", () => [completed(1)]);
    await run.append("b", () => [completed(2)]);
    const again = await run.append("a", () => { throw new Error("it must not decide again"); });
    expect(again).toMatchObject({ ok: true, repeated: true });
    expect(again.ok && again.first).toEqual(first.ok && first.first);
    expect((await run.read())?.events).toHaveLength(3);
  });

  it("RUN-22 EVT-12 refuses a change that is not in the table, and an event that the history does not permit", async () => {
    const { log } = fastLog();
    const run = log.run("0042");
    await run.create("start", { ...WHO, init: makeInit() });
    expect(await run.append("a", () => [move("created", "running", "started")])).toMatchObject({ ok: false, reason: "not-possible" });
    expect(await run.append("b", () => [move("preparing", "planning", "prepared")])).toMatchObject({ ok: false, reason: "not-possible" });
    expect(await run.append("c", () => [{ type: "candidate.created", payload: { candidate_sha: "short", changed_paths: [] } }])).toMatchObject({ ok: false, reason: "invalid" });
    expect(await run.append("d", () => ({ refuse: "not-newest" as const }))).toEqual({ ok: false, reason: "refused", refusal: "not-newest" });
    expect((await run.read())?.events).toHaveLength(1);
    await expect(run.append("e", () => [])).rejects.toThrow("at least one event");
  });

  it("EVT-12 a stored history that is not possible is an error, and nothing is written", async () => {
    const { storage, log } = fastLog();
    const bad = new RunLog().created().add("run.state", { from: "created", to: "running", cause: "started" });
    await storage.append(bad.events);
    await expect(log.run("0042").append("a", () => [completed(1)])).rejects.toThrow("event 2");
    expect(await storage.readRun("my-co", "0042")).toHaveLength(2);
  });

  it("EVT-9 EVT-12 calculates the end of a run from the stored events", async () => {
    const { storage, log } = fastLog();
    await storage.append(HISTORIES.running().log.events);
    const r = await log.run("0042").append("stop", () => [move("running", "cancelled", "stop_command"), { type: "run.finalized" }]);
    expect(r).toMatchObject({ ok: true, run: { snapshot: { state: "cancelled", finalized: true } } });
    expect(rebuildRun(await storage.readRun("my-co", "0042"))).toEqual(r.ok && r.run.snapshot);
    expect(await log.run("0042").append("late", () => [completed(1)])).toMatchObject({ ok: false, reason: "not-possible" });
  });

  it("EVT-8 decides again from the new state after a different process wrote first, a maximum of five times", async () => {
    for (const [times, ok] of [[4, true], [5, false]] as const) {
      const { storage, log } = disturbed(times);
      await storage.append(new RunLog().created().events);
      const seen: number[] = [];
      const r = await log.run("0042").append("a", (run) => { seen.push(run.snapshot.last_seq); return [completed(run.snapshot.last_seq)]; });
      expect(seen).toEqual([1, 2, 3, 4, 5]);
      if (ok) expect(r).toMatchObject({ ok: true, first: { envelope: { seq: 6 }, payload: { duration_ms: 5 } } });
      else expect(r).toEqual({ ok: false, reason: "contention" });
    }
  });

  it("RUN-12 the calls of one process wait for each other, so each one needs one attempt", async () => {
    const { log } = fastLog();
    await log.run("0042").create("start", { ...WHO, init: makeInit() });
    let decisions = 0;
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => log.run("0042").append(`k-${i}`, () => { decisions++; return [completed(i)]; })));
    expect(all.every((r) => r.ok)).toBe(true);
    expect(decisions).toBe(20);
  });
});

describe("events that need one append", () => {
  it.each(Object.keys(PAIRS))("EVT-12 %s: refuses each part alone, and stores the full pair", async (name) => {
    const pair = PAIRS[name]?.();
    if (pair === undefined) throw new Error(name);
    const { storage, log } = fastLog();
    await storage.append(pair.before);
    const run = log.run("0042");
    // Each shorter start of the append is what a crash between two appends would leave.
    for (let n = 1; n < pair.events.length; n++)
      expect(await run.append(`part-${n}`, () => pair.events.slice(0, n))).toMatchObject({ ok: false, reason: "incomplete-pair" });
    expect(await storage.readRun("my-co", "0042")).toHaveLength(pair.before.length);
    expect(await run.append("full", () => pair.events)).toMatchObject({ ok: true, repeated: false });
    expect(await storage.readRun("my-co", "0042")).toHaveLength(pair.before.length + pair.events.length);
  });

  it("EVT-11 the first manifest is the one of the configuration identity", async () => {
    const pair = PAIRS["config.recorded"]?.();
    const { storage, log } = fastLog();
    await storage.append(pair?.before ?? []);
    const other: NewEvent = { type: "context.delivered", payload: { reason: "start", manifest: MANIFEST, manifest_hash: manifestHash(MANIFEST) } };
    const events = (pair?.events ?? []).map((e) => (e.type === "context.delivered" ? other : e));
    expect(await log.run("0042").append("a", () => events)).toMatchObject({ ok: false, reason: "incomplete-pair" });
  });

  it("RUN-12 a candidate commit needs the end of its session in the same append", async () => {
    const pair = PAIRS["engine.session in running"]?.();
    const { storage, log } = fastLog();
    await storage.append(pair?.before ?? []);
    expect(await log.run("0042").append("a", () => pair?.events.slice(1) ?? [])).toMatchObject({ ok: false, reason: "incomplete-pair" });
  });
});

describe("the budget events of the gateway", () => {
  /** The history of a run in `running`, with this ID. The plan contains the ID, so its hash changes. */
  function running(id: string): RunEvent[] {
    const events = JSON.parse(JSON.stringify(HISTORIES.running().log.events).replaceAll("0042", id)) as RunEvent[];
    const { plan, plan_hash } = events.find((e) => e.envelope.type === "plan.proposed")?.payload as Payload<"plan.proposed">;
    return JSON.parse(JSON.stringify(events).replaceAll(plan_hash, planHash(plan))) as RunEvent[];
  }
  async function subject(): Promise<JournalSubject> {
    const { storage, log } = fastLog();
    for (const id of ["0042", "0043"]) expect(await storage.append(running(id))).toEqual({ ok: true, repeated: false });
    return {
      journal: new LogBudgetJournal(log),
      endRun: async (id) => { expect(await log.run(id).append("stop", () => [move("running", "cancelled", "stop_command")])).toMatchObject({ ok: true }); },
    };
  }
  const reserved = (id: string): BudgetEvent => ({ type: "budget.reserved", payload: { reservation_id: id, call_id: `call-${id}`, amount_microusd: "1000", price_list_version: "1" } });
  const released = (id: string, amount: string): BudgetEvent => ({ type: "budget.released", payload: { reservation_id: id, amount_microusd: amount } });

  it("GW-10 passes the same suite as the fake", async () => {
    const results = await runSuite(budgetJournalSuite, subject);
    expect(results.filter((r) => !r.passed)).toEqual([]);
    expect(results).toHaveLength(budgetJournalSuite.cases.length);
  });

  it("GW-9 RUN-13 refuses a run that does not exist, a wrong amount, and a reservation after run.finalized", async () => {
    const { storage, log } = fastLog();
    await storage.append(HISTORIES.running().log.events);
    const journal = new LogBudgetJournal(log);
    expect(await journal.read("none")).toEqual([]);
    expect(await journal.append("none", reserved("a"), "a")).toBe("refused");
    expect(await journal.append("0042", reserved("a"), "a")).toBe("stored");
    expect(await journal.append("0042", released("a", "999"), "b")).toBe("refused");
    expect(await journal.append("0042", released("a", "1000"), "b")).toBe("stored");
    await log.run("0042").append("stop", () => [move("running", "cancelled", "stop_command"), { type: "run.finalized" }]);
    expect(await journal.append("0042", reserved("c"), "c")).toBe("refused");
    expect(await journal.append("0042", reserved("a"), "a")).toBe("stored");
    expect(await journal.read("0042")).toHaveLength(2);
  });

  it("GW-10 a key of the run control is not a key of the gateway, and an unknown result is an error", async () => {
    const { storage, log } = fastLog();
    await storage.append(HISTORIES.running().log.events);
    await log.run("0042").append("a", () => [completed(1)]);
    expect(await new LogBudgetJournal(log).append("0042", reserved("a"), "a")).toBe("stored");
    const other = disturbed(5);
    await other.storage.append(new RunLog().created().events);
    await expect(new LogBudgetJournal(other.log).append("0042", reserved("a"), "a")).rejects.toThrow("Nothing was stored");
  });
});
