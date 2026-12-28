import assert from "node:assert/strict";
import { type Action, type Delivery, type EngineAdapter, type EngineEvent, type RunContext } from "../../src/index.ts";
import { fromText } from "../archive.ts";
import { type ContractSuite, contractCase } from "../contract.ts";
import { FakeTools } from "../fakes/session.ts";
import { MANIFEST, POLICY, TASK, hash, makePlan, makeRunIdentity } from "../samples.ts";

/**
 * What the engine does in its session: `write` writes `new` to `src/a.ts`, `ask` asks one question, `wait` does not
 * end until it is stopped, and `fail` has an error of its model. An adapter with a model uses recorded answers.
 */
export type EngineTask = "write" | "ask" | "wait" | "fail";
export interface EngineSubject {
  readonly engine: (task: EngineTask) => EngineAdapter;
}

export const makeDelivery = (over: Partial<Delivery> = {}): Delivery => ({
  phase: "running", reason: "start", task: TASK, plan: makePlan("0042"), feedback: [], manifest: { ...MANIFEST, phase: "running" },
  items: [{ content_hash: hash("agents"), text: "Rules" }], ...over,
});
export const makeRunContext = (over: Partial<RunContext> = {}): RunContext => ({
  run: makeRunIdentity(), phase: "running", policy: POLICY, assurance: { status: "not-calculated" }, workspace: "/workspace",
  gate: () => Promise.resolve({ decision: "allow", rule_id: "test" }), tools: new FakeTools(), ask: () => Promise.resolve({ answer: undefined }),
  gateway: { baseUrl: "http://127.0.0.1:0", runKey: "test" }, ...over,
});

async function session(s: EngineSubject, task: EngineTask, context: RunContext) {
  const adapter = s.engine(task);
  return adapter.start(await adapter.prepare(context), makeDelivery());
}
async function eventsOf(events: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const all: EngineEvent[] = [];
  for await (const e of events) all.push(e);
  return all;
}
const last = (all: readonly EngineEvent[]) => { const e = all.at(-1); return e?.type === "result" ? e.result : undefined; };

export const engineSuite: ContractSuite<EngineSubject> = {
  port: "engine",
  cases: [
    contractCase("ENG-11 the session ID is the first event, and one result is the last event", async (s) => {
      for (const task of ["write", "ask", "fail"] as const) {
        const all = await eventsOf((await session(s, task, makeRunContext())).events);
        assert.equal(all[0]?.type, "session", task);
        assert.deepEqual(all.flatMap((e, i) => (e.type === "result" || e.type === "session" ? [i] : [])), [0, all.length - 1], task);
        assert.equal(last(all), task === "fail" ? "error" : "completed", task);
      }
    }),
    contractCase("ASR-5 asks the gate before a tool operates, and waits for the decision", async (s) => {
      const tools = new FakeTools();
      const asked: Action[] = [];
      const gate = async (action: Action) => {
        await new Promise((done) => setTimeout(done, 1));
        assert.deepEqual(tools.calls, []);
        asked.push(action);
        return { decision: "allow", rule_id: "test" } as const;
      };
      const all = await eventsOf((await session(s, "write", makeRunContext({ tools, gate }))).events);
      assert.deepEqual(asked.map((a) => [a.kind, a.target]), [["fs.write", "src/a.ts"]]);
      const written = tools.files.get("src/a.ts");
      assert.equal(written?.type === "file" ? fromText(written.content) : "", "new");
      assert.deepEqual(all.flatMap((e) => (e.type === "action" ? [[e.digest, e.result]] : [])), [[asked[0]?.digest, "completed"]]);
    }),
    contractCase("ASR-5 a denied action and an error of the gate cause no tool call, and the session continues", async (s) => {
      for (const gate of [() => Promise.resolve({ decision: "deny", rule_id: "test" } as const), () => Promise.reject(new Error("no gate"))]) {
        const tools = new FakeTools();
        const all = await eventsOf((await session(s, "write", makeRunContext({ tools, gate }))).events);
        assert.deepEqual(tools.calls, []);
        assert.deepEqual(all.flatMap((e) => (e.type === "action" ? [e.result] : [])), ["failed"]);
        assert.equal(last(all), "completed");
      }
    }),
    contractCase("RUN-23 a question goes to the person", async (s) => {
      const asked: string[] = [];
      const ask: RunContext["ask"] = (q) => { asked.push(q.text); return Promise.resolve({ answer: "Up." }); };
      await eventsOf((await session(s, "ask", makeRunContext({ ask }))).events);
      assert.equal(asked.length, 1);
    }),
    contractCase("RUN-13 a stop ends the session, no tool operates after it, and a second stop has no effect", async (s) => {
      const tools = new FakeTools();
      const running = await session(s, "wait", makeRunContext({ tools }));
      const all = eventsOf(running.events);
      await running.stop("stop-command");
      await running.stop("limit");
      assert.equal(last(await all), "stopped");
      assert.deepEqual(tools.calls, []);
    }),
    contractCase("RUN-3 the prepared engine has the phase of its session, and each session has its own configuration", async (s) => {
      const adapter = s.engine("write");
      const planning = await adapter.prepare(makeRunContext({ phase: "planning" }));
      const running = await adapter.prepare(makeRunContext());
      assert.deepEqual([planning.phase, running.phase, planning.adapterId], ["planning", "running", adapter.id]);
      assert.notEqual(planning.configDirectory, running.configDirectory);
    }),
  ],
};
