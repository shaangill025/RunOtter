import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { START } from "@harness/contracts/testing";
import { openLogDatabase } from "../../src/log/database.ts";
import { Redactor } from "../../src/log/redaction.ts";
import { SqliteStorage } from "../../src/log/storage.ts";
import { EventLog } from "../../src/log/writer.ts";

/** A log that does not exist yet, in a folder that does not exist yet. */
export function newFile(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-log-")));
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  return join(dir, "state", "log.db");
}

/** Only for tests with no crash: to wait for the disk at each append makes generated tests slow. */
export function fastStorage(file = newFile(), redactor = new Redactor()): SqliteStorage {
  const db = openLogDatabase(file);
  db.exec("PRAGMA synchronous = OFF; PRAGMA fullfsync = OFF;");
  return new SqliteStorage(db, file, redactor);
}

/** A log with a fast storage. The times and the IDs are the same in each test. */
export function fastLog(file = newFile(), redactor = new Redactor()): { storage: SqliteStorage; log: EventLog } {
  const storage = fastStorage(file, redactor);
  return { storage, log: new EventLog({ storage, redactor, org_id: "my-co", now: () => START }) };
}
