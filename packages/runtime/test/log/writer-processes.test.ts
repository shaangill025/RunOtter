import { describe, expect, it } from "vitest";
import type { RunEvent } from "@harness/contracts";
import { RunLog } from "@harness/contracts/testing";
import { Redactor } from "../../src/log/redaction.ts";
import { openStorage } from "../../src/log/storage.ts";
import { EventLog } from "../../src/log/writer.ts";
import { newFile } from "./files.ts";
import { PAIRS } from "./pairs.ts";
import { startChild } from "./processes.ts";

// Real processes start slowly on a computer with other work.
describe("the writer in real processes", { timeout: 60_000 }, () => {
  it("EVT-8 RUN-12 processes that write at the same time: each operation has one effect", async () => {
    const file = newFile();
    const storage = openStorage(file, new Redactor());
    await storage.append(new RunLog().created().events);
    const names = ["a", "b", "c", "d"];
    const ends = await Promise.all(names.map((n) => startChild("parallel-write", file, n, "5").ended));
    expect(ends.map((e) => [e.code, e.errors])).toEqual(names.map(() => [0, ""]));
    expect(ends.flatMap((e) => e.lines).filter((l) => l.endsWith(" true"))).toHaveLength(20);
    const events = (await storage.readRun("my-co", "0042")) as RunEvent[];
    expect(events.map((e) => e.envelope.seq)).toEqual(Array.from({ length: 21 }, (_, i) => i + 1));
    expect(new Set(events.slice(1).map((e) => e.envelope.idempotency_key)).size).toBe(20);
    storage.close();
  });

  it("RUN-12 SIGKILL during the append of each pair stores none of it, and the run continues", async () => {
    const stop = async (name: string) => {
      const pair = PAIRS[name]?.();
      if (pair === undefined) throw new Error(name);
      const file = newFile();
      const first = openStorage(file, new Redactor());
      await first.append(pair.before);
      first.close();
      const end = await startChild("stop-pair", file, name, String(pair.before.length + 1)).ended;
      expect([name, end.signal, end.lines, end.errors]).toEqual([name, "SIGKILL", [], ""]);
      const redactor = new Redactor();
      const storage = openStorage(file, redactor);
      expect(await storage.readRun("my-co", "0042")).toHaveLength(pair.before.length);
      expect(await new EventLog({ storage, redactor, org_id: "my-co" }).run("0042").append("pair", () => pair.events)).toMatchObject({ ok: true, repeated: false });
      storage.close();
    };
    // Four processes at the same time: other work also uses this computer.
    const waiting = Object.keys(PAIRS);
    await Promise.all(Array.from({ length: 4 }, async () => { for (let n = waiting.shift(); n !== undefined; n = waiting.shift()) await stop(n); }));
  });
});
