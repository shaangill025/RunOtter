import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { openLogDatabase } from "../../src/log/database.ts";
import { SqliteStorage } from "../../src/log/storage.ts";

/** A log that does not exist yet, in a folder that does not exist yet. */
export function newFile(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-log-")));
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  return join(dir, "state", "log.db");
}

/** Only for tests with no crash: to wait for the disk at each append makes generated tests slow. */
export function fastStorage(file = newFile()): SqliteStorage {
  const db = openLogDatabase(file);
  db.exec("PRAGMA synchronous = OFF; PRAGMA fullfsync = OFF;");
  return new SqliteStorage(db, file);
}
