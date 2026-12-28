import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type StoragePort, rebuildRun } from "@harness/contracts";
import { EventListStorage, HISTORIES, RunLog, runSuite, storageSuite } from "@harness/contracts/testing";
import { DATABASE_VERSION, createLogFile, openLogDatabase } from "../../src/log/database.ts";
import { Redactor } from "../../src/log/redaction.ts";
import { SqliteStorage, openStorage } from "../../src/log/storage.ts";
import { manyEvents } from "./child.ts";
import { fastStorage, newFile } from "./files.ts";

const seqs = (events: readonly unknown[]) => events.map((e) => (e as { envelope: { seq: number } }).envelope.seq);
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

describe("the event log in SQLite", () => {
  it("EVT-5 passes the same suite as the two fakes", async () => {
    const results = await runSuite<StoragePort>(storageSuite, () => fastStorage());
    expect(results.filter((r) => !r.passed)).toEqual([]);
    expect(results).toHaveLength(storageSuite.cases.length);
  });

  it("EVT-1 EVT-8 gives the same results as a fake for each generated sequence of appends", async () => {
    const history = HISTORIES.merged().log.finalize().events;
    const part = fc.tuple(fc.nat(history.length), fc.integer({ min: 1, max: 5 }), fc.constantFrom("my-co", "other-co"), fc.constantFrom("none", "same", "each"));
    // One file for all sequences: each one has its own organizations.
    const real = fastStorage();
    let n = 0;
    await fc.assert(
      fc.property(fc.array(part, { maxLength: 12 }), async (parts) => {
        const fake = new EventListStorage();
        n++;
        for (const [from, count, name, keys] of parts) {
          const org = `${name}-${n}`;
          const begin = count % 2 === 0 ? from : (await fake.readRun(org, "0042")).length;
          const events = history.slice(begin, begin + count).map((e) => {
            const key = keys === "none" ? {} : { idempotency_key: keys === "same" ? "k" : `k-${e.envelope.seq}` };
            return { ...e, envelope: { ...e.envelope, org_id: org, ...key } } as typeof e;
          });
          expect(await real.append(events)).toEqual(await fake.append(events));
          expect(await real.readRun(org, "0042")).toEqual(await fake.readRun(org, "0042"));
          expect(await real.listRuns(org)).toEqual(await fake.listRuns(org));
        }
      }),
      { seed: 20261228, numRuns: 100 },
    );
    real.close();
  });

  it("EVT-9 a new process builds the state from the file", async () => {
    const file = newFile();
    const { events } = HISTORIES.awaiting_decision().log;
    const first = openStorage(file, new Redactor());
    await first.append(events);
    first.close();
    const second = openStorage(file, new Redactor());
    expect(rebuildRun(await second.readRun("my-co", "0042"))).toEqual(rebuildRun(events));
    second.close();
  });

  it("ORG-1 each row contains the organization, the team, and the run of its event", async () => {
    const file = newFile();
    const db = openLogDatabase(file);
    await new SqliteStorage(db, file, new Redactor()).append(new RunLog("0042", "other-co").created().events);
    expect(db.prepare("SELECT org_id, team_id, run_id, seq FROM events").all().map((r) => ({ ...r })))
      .toEqual([{ org_id: "other-co", team_id: "core", run_id: "0042", seq: 1 }]);
    db.close();
  });
});

describe("a stored event does not change", () => {
  it.each([
    ["UPDATE", "UPDATE events SET body = '{}' WHERE seq = 1"],
    ["DELETE", "DELETE FROM events WHERE seq = 1"],
    ["INSERT OR REPLACE with the same position", "INSERT OR REPLACE INTO events SELECT position, org_id, team_id, run_id, seq, 'x', NULL, type, '{}' FROM events WHERE seq = 1"],
    ["INSERT OR REPLACE with the same number", "INSERT OR REPLACE INTO events SELECT NULL, org_id, team_id, run_id, seq, 'x', NULL, type, '{}' FROM events WHERE seq = 1"],
  ])("EVT-1 refuses %s", async (_name, sql) => {
    const file = newFile();
    const db = openLogDatabase(file);
    const storage = new SqliteStorage(db, file, new Redactor());
    await storage.append(manyEvents("0042", 2).events);
    const before = await storage.readRun("my-co", "0042");
    expect(() => { db.exec(sql); }).toThrow("append-only");
    expect(await storage.readRun("my-co", "0042")).toEqual(before);
    db.close();
  });

  it("EVT-1 refuses a file with no trigger, or with a different one", () => {
    for (const change of [
      "DROP TRIGGER no_delete", "DROP INDEX one_seq",
      "DROP TRIGGER no_update; CREATE TRIGGER no_update BEFORE UPDATE ON events BEGIN SELECT 1; END",
    ]) {
      const file = newFile();
      const db = openLogDatabase(file);
      db.exec(change);
      db.close();
      expect(() => openStorage(file, new Redactor())).toThrow("not the ones of this version");
    }
  });
});

describe("a file that the harness cannot use", () => {
  async function sample(): Promise<string> {
    const file = newFile();
    const storage = openStorage(file, new Redactor());
    await storage.append(manyEvents("0042", 40).events);
    storage.close();
    return file;
  }
  const change = (file: string, sql: string) => {
    const db = new DatabaseSync(file);
    db.exec(sql);
    db.close();
  };
  const cases: [string, string, (file: string) => void][] = [
    ["a newer version", "Use a newer harness", (f) => { change(f, `PRAGMA user_version = ${DATABASE_VERSION + 1}`); }],
    ["an earlier version", "test log of an earlier version", (f) => { change(f, `PRAGMA user_version = ${DATABASE_VERSION - 1}`); }],
    ["a different database", "not an event log", (f) => { change(f, "PRAGMA application_id = 1"); }],
    ["text", "not a database", (f) => { writeFileSync(f, "This is not a database.\n".repeat(400).slice(0, 8192)); }],
    ["an empty file", "a part of the file is absent", (f) => { truncateSync(f, 0); }],
    ["a file with no last page", "is damaged", (f) => { truncateSync(f, statSync(f).size - 4096); }],
    ["a file with no last byte", "a part of the file is absent", (f) => { truncateSync(f, statSync(f).size - 1); }],
    ["a mode that is too wide", "Its mode must be 0600", (f) => { chmodSync(f, 0o644); }],
    ["a folder with write permission for others", "can write to the folder", (f) => { chmodSync(dirname(f), 0o777); }],
  ];
  it.each(cases)("EVT-5 refuses %s, with no write", async (_name, message, damage) => {
    const file = await sample();
    damage(file);
    const [bytes, names] = [readFileSync(file), readdirSync(dirname(file))];
    expect(() => openStorage(file, new Redactor())).toThrow(message);
    expect(readFileSync(file).equals(bytes)).toBe(true);
    expect(readdirSync(dirname(file))).toEqual(names);
  });

  it("EVT-5 refuses a newer log of a process that stopped, and its WAL file also does not change", async () => {
    const file = await sample();
    change(file, `PRAGMA user_version = ${DATABASE_VERSION + 1}`);
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE later (a TEXT)");
    const copy = newFile();
    mkdirSync(dirname(copy), { mode: 0o700 });
    for (const end of ["", "-wal"]) copyFileSync(`${file}${end}`, `${copy}${end}`);
    db.close();
    const bytes = () => ["", "-wal"].map((end) => readFileSync(`${copy}${end}`).toString("base64"));
    const before = bytes();
    expect(before[1]).not.toBe("");
    expect(() => openStorage(copy, new Redactor())).toThrow("Use a newer harness");
    expect(bytes()).toEqual(before);
  });

  it("EVT-1 a process that makes the file too late does not replace a log with events", async () => {
    const file = await sample();
    createLogFile(file);
    const storage = openStorage(file, new Redactor());
    expect(await storage.readRun("my-co", "0042")).toHaveLength(41);
    storage.close();
    expect(readdirSync(dirname(file))).toEqual(["log.db"]);
  });

  it("EVT-5 refuses a link, a folder, a WAL file that is a link, and a WAL file with no log", async () => {
    const file = await sample();
    const other = join(dirname(file), "other.db");
    symlinkSync(file, other);
    expect(() => openStorage(other, new Redactor())).toThrow("A link is not permitted");
    symlinkSync(file, `${file}-wal`);
    expect(() => openStorage(file, new Redactor())).toThrow("A link is not permitted");
    const folder = newFile();
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    expect(() => openStorage(folder, new Redactor())).toThrow("not a normal file");
    const alone = newFile();
    mkdirSync(dirname(alone), { mode: 0o700 });
    writeFileSync(`${alone}-wal`, "x", { mode: 0o600 });
    expect(() => openStorage(alone, new Redactor())).toThrow("removed or moved");
    expect(existsSync(alone)).toBe(false);
    expect(() => openStorage("log.db", new Redactor())).toThrow("absolute");
  });

  it("EVT-5 the files have the mode 0600 and a new folder has the mode 0700", async () => {
    const file = newFile();
    const storage = openStorage(file, new Redactor());
    await storage.append(manyEvents("0042", 1).events);
    expect(readdirSync(dirname(file)).sort()).toEqual(["log.db", "log.db-shm", "log.db-wal"]);
    for (const n of readdirSync(dirname(file))) expect(statSync(join(dirname(file), n)).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
    storage.close();
  });

  it("EVT-1 opens the files of a process that stopped, also if only the WAL file has the events", async () => {
    const file = newFile();
    const storage = openStorage(file, new Redactor());
    await storage.append(manyEvents("0042", 40).events);
    const copy = newFile();
    mkdirSync(dirname(copy), { mode: 0o700 });
    for (const end of ["", "-wal"]) copyFileSync(`${file}${end}`, `${copy}${end}`);
    storage.close();
    const second = openStorage(copy, new Redactor());
    expect(seqs(await second.readRun("my-co", "0042"))).toEqual(upTo(41));
    second.close();
  });

  it("EVT-1 a full disk stores none of the events, and the log continues to operate", async () => {
    const file = newFile();
    const db = openLogDatabase(file);
    const storage = new SqliteStorage(db, file, new Redactor());
    const { events } = manyEvents("0042", 200);
    await storage.append(events.slice(0, 1));
    db.exec("PRAGMA max_page_count = 20");
    await expect(storage.append(events.slice(1))).rejects.toThrow("full");
    expect(await storage.readRun("my-co", "0042")).toHaveLength(1);
    db.exec("PRAGMA max_page_count = 10000");
    expect(await storage.append(events.slice(1))).toEqual({ ok: true, repeated: false });
    storage.close();
  });

  it("EVT-5 a newer harness that changes the version of an open log stops the next append", async () => {
    const file = await sample();
    const storage = openStorage(file, new Redactor());
    change(file, `PRAGMA user_version = ${DATABASE_VERSION + 1}`);
    await expect(storage.append(new RunLog("0043").created().events)).rejects.toThrow("Use a newer harness");
    expect(await storage.listRuns("my-co")).toEqual(["0042"]);
    storage.close();
  });

  it("EVT-1 an event that is not JSON data gives an error with no part of its text", async () => {
    const file = newFile();
    const db = openLogDatabase(file);
    db.exec("INSERT INTO events (org_id, team_id, run_id, seq, event_id, type, body) VALUES ('my-co', 'core', '0042', 1, 'e', 'run.state', 'private text')");
    const storage = new SqliteStorage(db, file, new Redactor());
    await expect(storage.readRun("my-co", "0042")).rejects.toThrow(/is damaged: an event is not JSON data$/);
    storage.close();
  });
});
