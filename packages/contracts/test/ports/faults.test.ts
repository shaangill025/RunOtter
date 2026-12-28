import { describe, expect, it } from "vitest";
import type { StoragePort } from "../../src/index.ts";
import { EventListStorage, FakeSandbox, FaultyProcess, ProcessStopped, RunDriver, makeSandboxSpec, runSuite, storageSuite } from "../../testing/index.ts";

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
});
