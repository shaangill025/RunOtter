import { describe, expect, it } from "vitest";
import type { StoragePort } from "../../src/index.ts";
import {
  EventListStorage, FakeSandbox, FakeSessionEnvironment, type Fault, FaultyProcess, POLICY, ProcessStopped, RunDriver, makeDelivery, makeFakeEngine,
  makeRunContext, makeSandboxSpec, makeSessionInput, runSuite, storageSuite,
} from "../../testing/index.ts";

const events = new RunDriver().step("started").log.events;
const never = () => new AbortController().signal;

describe("the wrapper for faults", () => {
  it("changes nothing without a fault, also for a class with private fields", async () => {
    const results = await runSuite<StoragePort>(storageSuite, () => new FaultyProcess().wrap("storage", new EventListStorage()));
    expect(results.filter((r) => !r.passed)).toEqual([]);
  });

  it("RUN-36 a stop before a call has no effect, and a stop after it keeps the effect", async () => {
    for (const [type, stored] of [["stop-before", 0], ["stop-after", events.length]] as const) {
      const storage = new EventListStorage();
      const process = new FaultyProcess([{ at: "storage.append", effect: { type } }]);
      await expect(process.wrap("storage", storage).append(events)).rejects.toThrow(ProcessStopped);
      expect(await storage.readRun("my-co", events[0]?.envelope.run_id ?? "")).toHaveLength(stored);
    }
  });

  it("after a stop, no port of the process operates, and a new process continues", async () => {
    const storage = new EventListStorage();
    const process = new FaultyProcess([{ at: "storage.listRuns", call: 2, effect: { type: "stop-before" } }]);
    const [s, sandbox] = [process.wrap("storage", storage), process.wrap("sandbox", new FakeSandbox())];
    await s.listRuns("my-co");
    await expect(s.listRuns("my-co")).rejects.toThrow(ProcessStopped);
    await expect(sandbox.create(makeSandboxSpec(), never())).rejects.toThrow(ProcessStopped);
    expect(process.calls).toEqual(["storage.listRuns", "storage.listRuns"]);
    expect(await new FaultyProcess().wrap("storage", storage).listRuns("my-co")).toEqual([]);
  });

  it("gives an error, a refusal, and a late answer", async () => {
    let release: () => void = () => undefined;
    const until = new Promise<void>((done) => { release = done; });
    const sandbox = new FaultyProcess([
      { at: "sandbox.create", effect: { type: "error", message: "no driver" } },
      { at: "sandbox.create", call: 2, effect: { type: "answer", value: { ok: false, reason: "aborted" } } },
      { at: "sandbox.create", call: 3, effect: { type: "late", until } },
    ]).wrap("sandbox", new FakeSandbox());
    const create = () => sandbox.create(makeSandboxSpec(), never());
    await expect(create()).rejects.toThrow("no driver");
    expect(await create()).toEqual({ ok: false, reason: "aborted" });
    expect(await sandbox.list()).toEqual([]);
    let answered = false;
    const late = create().then((r) => { answered = true; return r; });
    await new Promise((done) => setTimeout(done, 5));
    // The effect is there before the answer.
    expect([answered, (await sandbox.list()).length]).toEqual([false, 1]);
    release();
    expect((await late).ok).toBe(true);
  });

  it("the objects in an answer also stop with the process", async () => {
    const wrapped = (faults: Fault[]) => {
      const process = new FaultyProcess(faults);
      return {
        process,
        environment: process.wrap("sessions", new FakeSessionEnvironment(), {
          inside: { open: (r) => (r.ok ? { ...r, session: process.wrap("session", { ...r.session, tools: process.wrap("tools", r.session.tools) }) } : r) },
        }),
      };
    };
    const { process, environment } = wrapped([{ at: "tools.write", call: 2, effect: { type: "stop-after" } }]);
    const r = await environment.open(makeSessionInput(), never());
    if (!r.ok) throw new Error(r.reason);
    const write = (path: string) => r.session.tools.write({ path, content: "x" }, never());
    expect((await write("a")).ok).toBe(true);
    await expect(write("b")).rejects.toThrow(ProcessStopped);
    await expect(write("c")).rejects.toThrow(ProcessStopped);
    await expect(r.session.close()).rejects.toThrow(ProcessStopped);
    await expect((async () => { for await (const q of r.session.questions) throw new Error(q.text); })()).rejects.toThrow(ProcessStopped);
    expect(process.calls).toEqual(["sessions.open", "tools.write", "tools.write"]);
  });

  it("an engine keeps its methods with no promise, and can stop at each event", async () => {
    const start = async (faults: Fault[]) => {
      const process = new FaultyProcess(faults);
      const engine = process.wrap("engine", makeFakeEngine().engine("write"), {
        sync: ["capabilities", "start", "resume"], inside: { start: (s) => process.wrap("engine-session", s) },
      });
      expect(engine.capabilities(POLICY).candidate).toBe(true);
      return engine.start(await engine.prepare(makeRunContext()), makeDelivery());
    };
    const read = async (faults: Fault[]) => {
      const types: string[] = [];
      const { events: all } = await start(faults);
      try { for await (const e of all) types.push(e.type); } catch (e) { types.push((e as Error).name); }
      return types;
    };
    expect(await read([])).toEqual(["session", "message", "action", "result"]);
    expect(await read([{ at: "engine-session.events", call: 3, effect: { type: "stop-before" } }])).toEqual(["session", "message", "ProcessStopped"]);
    await expect(start([{ at: "engine.start", effect: { type: "error", message: "no engine" } }])).rejects.toThrow("no engine");
  });

  it("a stop during a different call gives that call no answer", async () => {
    const storage = new EventListStorage();
    let release: () => void = () => undefined;
    const until = new Promise<void>((done) => { release = done; });
    const s = new FaultyProcess([{ at: "storage.append", effect: { type: "late", until } }, { at: "storage.listRuns", effect: { type: "stop-before" } }]).wrap("storage", storage);
    const append = s.append(events);
    const refused = expect(append).rejects.toThrow(ProcessStopped);
    await expect(s.listRuns("my-co")).rejects.toThrow(ProcessStopped);
    release();
    await refused;
    expect(await storage.readRun("my-co", events[0]?.envelope.run_id ?? "")).toHaveLength(events.length);
  });

  it("a stop ends a read that waits, and a break closes the source", async () => {
    let closed = 0;
    const source = {
      stop: () => Promise.resolve(),
      endless: (async function* () { try { yield 1; await new Promise(() => undefined); } finally { closed++; } })(),
      short: (async function* () { try { await Promise.resolve(); yield 1; yield 2; } finally { closed++; } })(),
    };
    const s = new FaultyProcess([{ at: "source.stop", effect: { type: "stop-before" } }]).wrap("source", source);
    for await (const n of s.short) if (n === 1) break;
    expect(closed).toBe(1);
    const seen: number[] = [];
    const reader = (async () => { for await (const n of s.endless) seen.push(n); })();
    const refused = expect(reader).rejects.toThrow(ProcessStopped);
    await new Promise((done) => setTimeout(done, 1));
    await expect(s.stop()).rejects.toThrow(ProcessStopped);
    await refused;
    expect(seen).toEqual([1]);
  });
});
