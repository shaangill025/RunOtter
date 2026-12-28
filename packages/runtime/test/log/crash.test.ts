import { describe, expect, it } from "vitest";
import { Redactor } from "../../src/log/redaction.ts";
import { openStorage } from "../../src/log/storage.ts";
import { manyEvents } from "./child.ts";
import { newFile } from "./files.ts";
import { startChild } from "./processes.ts";

const seqs = (events: readonly unknown[]) => events.map((e) => (e as { envelope: { seq: number } }).envelope.seq);
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

// Real processes start slowly on a computer with other work.
describe("a process that stops", { timeout: 60_000 }, () => {
  const prepare = async () => {
    const file = newFile();
    const storage = openStorage(file, new Redactor());
    await storage.append(manyEvents("0042", 0).events);
    storage.close();
    return file;
  };

  it("EVT-1 SIGKILL before, during, and after an append of 50 events leaves all or none", async () => {
    const points = [["before", 1], ["2", 1], ["26", 1], ["51", 1], ["after", 51]] as const;
    await Promise.all(points.map(async ([point, expected]) => {
      const file = await prepare();
      const end = await startChild("stop-append", file, point).ended;
      expect([point, end.signal, end.errors]).toEqual([point, "SIGKILL", ""]);
      expect(end.lines).toEqual(point === "after" ? ['{"ok":true,"repeated":false}'] : []);
      const storage = openStorage(file, new Redactor());
      expect(seqs(await storage.readRun("my-co", "0042"))).toEqual(upTo(expected));
      expect(await storage.append(manyEvents("0042", 51).events.slice(expected))).toEqual({ ok: true, repeated: false });
      storage.close();
    }));
  });

  it("EVT-1 SIGKILL from outside at any time: no event that was confirmed is lost", async () => {
    await Promise.all([5, 23, 61, 140].map(async (ms) => {
      const file = await prepare();
      const child = startChild("append-always", file);
      await child.line("stored");
      await new Promise((done) => setTimeout(done, ms));
      child.process.kill("SIGKILL");
      const confirmed = Number((await child.ended).lines.at(-1)?.split(" ")[1]);
      const storage = openStorage(file, new Redactor());
      const events = seqs(await storage.readRun("my-co", "0042"));
      storage.close();
      expect(events).toEqual(upTo(events.length));
      expect(events.length % 20).toBe(1);
      // The process can stop after COMMIT and before its message.
      expect([confirmed, confirmed + 20]).toContain(events.length);
    }));
  });
});
