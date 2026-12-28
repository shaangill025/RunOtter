import { describe, expect, it } from "vitest";
import { type RunEvent, type StoragePort, planHash, rebuildRun } from "@harness/contracts";
import { type Fault, FaultyProcess, POLICY, ProcessStopped, SCANNER, commit, hash, makeInit, makePlan } from "@harness/contracts/testing";
import { Redactor } from "../../src/log/redaction.ts";
import { EventLog, type NewEvent, type StoredRun } from "../../src/log/writer.ts";
import { fastStorage } from "./files.ts";
import { PAIRS } from "./pairs.ts";

const CANDIDATE = commit("candidate");
const CHECKS = ["types", "tests"];
type Change = Extract<NewEvent, { type: "run.state" }>["payload"];
const move = (payload: Change): NewEvent => ({ type: "run.state", payload });

/** The world outside the log. It stays after a stop of the process. */
class World {
  published = 0;
  #pr: string | undefined;
  check(): Promise<void> { return Promise.resolve(); }
  /** Reads the actual state first, so a repeated publication makes no second PR (RUN-12). */
  publish(): Promise<string> {
    if (this.#pr === undefined) { this.published++; this.#pr = "17"; }
    return Promise.resolve(this.#pr);
  }
}

/** One step from the state in the log only. A small example of the executor of stream D: it shows that the log is sufficient. */
async function step(log: EventLog, world: World): Promise<boolean> {
  const run = log.run("0042");
  const write = async (key: string, ...events: NewEvent[]) => {
    const r = await run.append(key, () => events);
    if (!r.ok) throw new Error(`${key}: ${JSON.stringify(r)}`);
  };
  const now: StoredRun | undefined = await run.read();
  if (now === undefined) {
    const r = await run.create("create", { team_id: "core", actor_id: "me", init: makeInit() });
    if (!r.ok) throw new Error(r.reason);
    return true;
  }
  const { snapshot: s, events } = now;
  const count = (type: string) => events.filter((e) => e.envelope.type === type).length;
  switch (s.state) {
    case "created":
      await write("begin", move({ from: "created", to: "preparing", cause: "started" }));
      return true;
    case "preparing":
      if (s.policy === undefined) await write("policy", { type: "policy.recorded", payload: { policy: POLICY } });
      else if (count("secret.scan") === 0) await write("scan", { type: "secret.scan", payload: { phase: "start", commit_sha: s.init.start_commit, scanner: SCANNER, result: "clean", findings: [] } });
      else await write("config", ...(PAIRS["config.recorded"]?.().events ?? []));
      return true;
    case "planning": {
      const plan = makePlan("0042");
      await write("plan-1", { type: "plan.proposed", payload: { plan, plan_hash: planHash(plan) } }, move({ from: "planning", to: "awaiting_plan_approval", cause: "plan_proposed" }));
      return true;
    }
    case "awaiting_plan_approval": {
      const plan = makePlan("0042");
      await write("approve-1", { type: "plan.approved", payload: { plan_id: plan.id, plan_hash: planHash(plan) } }, move({ from: "awaiting_plan_approval", to: "running", cause: "plan_approved" }));
      return true;
    }
    case "running": {
      const sessions = events.flatMap((e) => ("event" in e.payload ? [e.payload] : []));
      const last = sessions.at(-1);
      // Only a stop leaves an open session here: this executor ends it in the same call.
      if (last?.event === "started") await write(`${last.session_id}-lost`, { type: "engine.session", payload: { event: "ended", phase: "running", session_id: last.session_id, result: "error" } });
      const session_id = `session-${sessions.filter((e) => e.event === "started").length + 1}`;
      await write(session_id, { type: "engine.session", payload: { event: "started", phase: "running", session_id } });
      await write(`${session_id}-ended`,
        { type: "engine.session", payload: { event: "ended", phase: "running", session_id, result: "completed" } },
        { type: "candidate.created", payload: { candidate_sha: CANDIDATE, changed_paths: ["src/billing/total.ts"] } },
        move({ from: "running", to: "checking", cause: "session_ended" }));
      return true;
    }
    case "checking": {
      const id = CHECKS.find((c) => !s.checks.has(c));
      if (id !== undefined) {
        await world.check();
        await write(`check-${id}`, { type: "check.result", payload: { check_id: id, candidate_sha: CANDIDATE, result: "passed", source: { type: "check", end: "exited", exit_code: 0, duration_ms: 1, output_hash: hash(id) } } });
      } else if (!s.checks.has("proof-0")) {
        await write("proof", { type: "check.result", payload: { check_id: "proof-0", candidate_sha: CANDIDATE, result: "passed", source: { type: "proof", criterion: 0, proof_type: "red-green", target_end: "assertion-failed", candidate_end: "passed", output_hash: hash("p") } } });
      } else if (count("secret.scan") === 1) {
        await write("scan-2", { type: "secret.scan", payload: { phase: "publication", commit_sha: CANDIDATE, scanner: SCANNER, result: "clean", findings: [] } });
      } else {
        const pr_id = await world.publish();
        await write("publication", { type: "publication.completed", payload: { pr_id, branch: "agent/0042", candidate_sha: CANDIDATE } }, move({ from: "checking", to: "pr_open", cause: "checks_passed" }));
      }
      return true;
    }
    case "pr_open":
      await write("end", move({ from: "pr_open", to: "merged", cause: "pr_merged", pr_end: { by: "me", by_kind: "person", head_commit: CANDIDATE } }), { type: "run.finalized" });
      return true;
    case "repairing": case "awaiting_decision": case "planned": case "merged": case "closed": case "failed": case "cancelled":
      return false;
  }
}

/** Operates until the end. After a stop, a new process continues with the same storage and the same world. */
async function execute(storage: StoragePort, org_id: string, world: World, faults: readonly Fault[]): Promise<FaultyProcess> {
  const process = new FaultyProcess(faults);
  const log = new EventLog({ storage: process.wrap("storage", storage), redactor: new Redactor(), org_id });
  const w = process.wrap("world", world);
  while (await step(log, w));
  return process;
}
const summary = (stored: readonly unknown[]) => {
  const events = stored as RunEvent[];
  const results = events.flatMap((e) => ("check_id" in e.payload ? [e.payload.check_id] : []));
  const s = rebuildRun(stored);
  return { state: s.state, finalized: s.finalized, results, publications: events.filter((e) => e.envelope.type === "publication.completed").length };
};

describe("a run that continues from the log", () => {
  it("RUN-12 EVT-9 a stop after each write and before each effect gives the same end as no stop", { timeout: 60_000 }, async () => {
    // One file, and one organization for each attempt.
    const storage = fastStorage();
    const { calls } = await execute(storage, "no-stop", new World(), []);
    const expected = summary(await storage.readRun("no-stop", "0042"));
    expect(expected).toEqual({ state: "merged", finalized: true, results: [...CHECKS, "proof-0"], publications: 1 });
    const seen = new Map<string, number>();
    // The process loses only its memory. Thus a stop before a call leaves the same data as a stop after the call before it,
    // and a stop at a read leaves the same data as a stop at the next write.
    const points = calls.map((at) => { const call = (seen.get(at) ?? 0) + 1; seen.set(at, call); return { at, call }; }).filter(({ at }) => at !== "storage.readRun");
    expect(points.length).toBeGreaterThan(15);
    const stops: Fault[] = [...points.slice(0, 1).map((p) => ({ ...p, effect: { type: "stop-before" } as const })), ...points.map((p) => ({ ...p, effect: { type: "stop-after" } as const }))];
    for (const [i, stop] of stops.entries()) {
      const world = new World();
      await expect(execute(storage, `stop-${i}`, world, [stop])).rejects.toThrow(ProcessStopped);
      await execute(storage, `stop-${i}`, world, []);
      expect([stop, summary(await storage.readRun(`stop-${i}`, "0042")), world.published]).toEqual([stop, expected, 1]);
    }
    storage.close();
  });
});
