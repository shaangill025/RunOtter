// The jobs of the child processes in the tests of the log. `process.kill` with SIGKILL gives no time to end anything.
import { writeSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { RunLog, hash } from "@harness/contracts/testing";
import { openLogDatabase } from "../../src/log/database.ts";
import { lockRun } from "../../src/log/lock.ts";
import { Redactor } from "../../src/log/redaction.ts";
import { SqliteStorage, openStorage } from "../../src/log/storage.ts";
import { EventLog } from "../../src/log/writer.ts";
import { PAIRS } from "./pairs.ts";

const say = (text: string) => { writeSync(1, `${text}\n`); };
const die = (): never => {
  process.kill(process.pid, "SIGKILL");
  for (;;);
};
/** The process stops during the transaction, immediately after the row with this sequence number. */
function dieAt(db: DatabaseSync, seq: number): void {
  db.function("die", die);
  db.exec(`CREATE TEMP TRIGGER stop AFTER INSERT ON main.events WHEN NEW.seq = ${seq} BEGIN SELECT die(); END`);
}
/** `count` events after the first one. The log of a run has the same events in each process. */
export function manyEvents(runId: string, count: number): RunLog {
  const log = new RunLog(runId).created();
  for (let i = 0; i < count; i++) log.add("action.completed", { action_digest: hash("a"), duration_ms: i });
  return log;
}

const jobs: Record<string, (file: string, ...args: string[]) => Promise<void>> = {
  /** 50 events in one append, and a stop at a selected point. */
  "stop-append": async (file, point = "") => {
    const db = openLogDatabase(file);
    const storage = new SqliteStorage(db, file, new Redactor());
    if (point === "before") die();
    if (point !== "after") dieAt(db, Number(point));
    say(JSON.stringify(await storage.append(manyEvents("0042", 50).events.slice(1))));
    die();
  },
  /** One pair with the writer, and a stop after its row with the number `at`. */
  "stop-pair": async (file, name = "", at = "") => {
    const db = openLogDatabase(file);
    const redactor = new Redactor();
    dieAt(db, Number(at));
    const log = new EventLog({ storage: new SqliteStorage(db, file, redactor), redactor, org_id: "my-co" });
    say(JSON.stringify(await log.run("0042").append("pair", () => PAIRS[name]?.().events ?? [])));
  },
  /** Commands of one run at the same time. A command that lost five times is given again, as a person does. */
  "parallel-write": async (file, name = "", count = "0") => {
    const redactor = new Redactor();
    const storage = openStorage(file, redactor);
    const run = new EventLog({ storage, redactor, org_id: "my-co" }).run("0042");
    for (let i = 0; i < Number(count); i++) {
      for (;;) {
        const r = await run.append(`${name}-${i}`, () => [{ type: "action.completed", payload: { action_digest: hash(name), duration_ms: i } }]);
        if (r.ok) break;
        if (r.reason !== "contention") throw new Error(r.reason);
      }
      // The same key a second time has no effect.
      const again = await run.append(`${name}-${i}`, () => { throw new Error("a repeated operation decides again"); });
      say(`${name}-${i} ${String(again.ok && again.repeated)}`);
    }
    storage.close();
  },
  /** Holds the lock of a run until the parent stops the process. */
  lock: async (file) => {
    say(lockRun(file) === undefined ? "refused" : "locked");
    await new Promise((done) => setTimeout(done, 50_000));
  },
  /** Appends of 20 events with no end. The parent stops the process at a time that nobody selected. */
  "append-always": async (file) => {
    const storage = openStorage(file, new Redactor());
    const log = manyEvents("0042", 0);
    for (;;) {
      for (let i = 0; i < 20; i++) log.add("action.completed", { action_digest: hash("a"), duration_ms: i });
      const r = await storage.append(log.events.slice(-20));
      if (!r.ok) throw new Error(r.reason);
      say(`stored ${log.events.length}`);
    }
  },
  /** Writes to a run that all processes use, and to its own run. */
  "parallel-append": async (file, name = "", count = "0") => {
    const storage = openStorage(file, new Redactor());
    const own = new RunLog(name).created();
    await storage.append(own.events);
    for (let i = 0; i < Number(count); i++) {
      own.add("action.completed", { action_digest: hash("a"), duration_ms: i });
      const r = await storage.append(own.events.slice(-1));
      if (!r.ok) throw new Error(r.reason);
      for (;;) {
        const seq = (await storage.readRun("my-co", "0042")).length + 1;
        const event = own.make("action.completed", { action_digest: hash("a"), duration_ms: i }, { run_id: "0042", id: `${name}-${i}`, seq });
        const shared = await storage.append([event]);
        if (shared.ok) break;
        if (shared.reason !== "sequence") throw new Error(shared.reason);
      }
      say(`${name}-${i}`);
    }
    storage.close();
  },
};

if (import.meta.main) {
  const [job = "", file = "", ...args] = process.argv.slice(2);
  await jobs[job]?.(file, ...args);
}
