// @req EVT-1, EVT-5
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

/** The harness cannot use the file. Nothing was written to it. */
export class LogFileError extends Error {
  override readonly name = "LogFileError";
}

/** "RunO" as a number. It shows that the file is a log of this harness. */
const APPLICATION_ID = 0x52756e4f;
/** The format of the file. During M2, a change of version 1 of the events also changes this number (plan-shared.md). */
export const DATABASE_VERSION = 1;
const PAGE_SIZE = 4096;
const LOCK_WAIT_MS = 5000;

const SCHEMA = `
CREATE TABLE events (
  position INTEGER PRIMARY KEY,
  org_id TEXT NOT NULL, team_id TEXT, run_id TEXT, seq INTEGER,
  event_id TEXT NOT NULL, idempotency_key TEXT, type TEXT NOT NULL,
  body TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX one_seq ON events (org_id, run_id, seq) WHERE run_id IS NOT NULL;
CREATE UNIQUE INDEX one_id ON events (org_id, event_id);
CREATE UNIQUE INDEX one_key ON events (org_id, ifnull(run_id, ''), idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX shared ON events (org_id) WHERE run_id IS NULL;
CREATE TRIGGER no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'the event log is append-only'); END;
CREATE TRIGGER no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'the event log is append-only'); END;
`;

const hasCode = (e: unknown, code: string) => e instanceof Error && "code" in e && e.code === code;
/** The primary result code of SQLite, for example 5 for a lock. */
const sqliteCode = (e: unknown): number | undefined =>
  e instanceof Error && "errcode" in e && typeof e.errcode === "number" ? e.errcode & 0xff : undefined;
const BUSY = 5;
const CORRUPT = 11;
const NOT_A_DATABASE = 26;
/** A different process has the lock. */
export const isBusy = (e: unknown): boolean => sqliteCode(e) === BUSY;

const pragma = (db: DatabaseSync, name: string): unknown => Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0];
const objectsOf = (db: DatabaseSync): string => JSON.stringify(db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all());

function expectedObjects(): string {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(SCHEMA);
    return objectsOf(db);
  } finally {
    db.close();
  }
}

/**
 * A normal file of this user, that nobody else can read. It uses `lstat` only: to open and close a database file apart
 * from SQLite removes the locks of this process.
 */
export function checkPrivateFile(file: string): { size: number } | undefined {
  const s = lstatSync(file, { throwIfNoEntry: false });
  if (s === undefined) return undefined;
  if (!s.isFile()) throw new LogFileError(`${file} is not a normal file. A link is not permitted`);
  if (process.getuid !== undefined && s.uid !== process.getuid()) throw new LogFileError(`${file} belongs to a different user`);
  if ((s.mode & 0o077) !== 0) throw new LogFileError(`other users can open ${file}. Its mode must be 0600`);
  return s;
}

/** Makes the folder if it is absent. A different user must not be able to put a different file in it. */
export function ensurePrivateFolder(folder: string): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const s = lstatSync(folder);
  if (!s.isDirectory()) throw new LogFileError(`${folder} is not a folder. A link is not permitted`);
  if (process.getuid !== undefined && s.uid !== process.getuid()) throw new LogFileError(`${folder} belongs to a different user`);
  if ((s.mode & 0o022) !== 0) throw new LogFileError(`other users can write to the folder ${folder}`);
}

/** Makes a complete database first and then gives it its name. Thus an empty file with this name is always damage. If the log exists, it does not change. */
export function createLogFile(file: string): void {
  const folder = dirname(file);
  const part = join(folder, `.part-${randomUUID()}.db`);
  try {
    closeSync(openSync(part, "wx", 0o600));
    const db = new DatabaseSync(part);
    try {
      db.exec("PRAGMA synchronous = FULL; PRAGMA fullfsync = ON;");
      db.exec(`BEGIN; PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${DATABASE_VERSION}; ${SCHEMA} COMMIT;`);
      db.exec("PRAGMA journal_mode = WAL");
    } finally {
      db.close();
    }
    try {
      // `link` and not `rename`: a second process that starts now must not replace a log that has events.
      linkSync(part, file);
    } catch (e) {
      if (!hasCode(e, "EEXIST")) throw e;
    }
    const handle = openSync(folder, "r");
    try {
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
  } finally {
    rmSync(part, { force: true });
  }
}

/** Refuses each file that is not a log of this version with its full protection. */
function checkContents(db: DatabaseSync, file: string): void {
  if (pragma(db, "application_id") !== APPLICATION_ID) throw new LogFileError(`${file} is a database, but not an event log of this harness`);
  checkVersion(db, file);
  if (objectsOf(db) !== expectedObjects()) throw new LogFileError(`the tables or the triggers of ${file} are not the ones of this version`);
}

export function checkVersion(db: DatabaseSync, file: string): void {
  const version = pragma(db, "user_version");
  if (version === DATABASE_VERSION) return;
  throw new LogFileError(
    typeof version === "number" && version > DATABASE_VERSION
      ? `${file} has the version ${version}, and this harness knows only the version ${DATABASE_VERSION}. Use a newer harness`
      : `${file} is a test log of an earlier version (${String(version)}). The harness does not convert it. Move it to a different place`,
  );
}

/** The same error with a text for a person, if it comes from the file or from its lock. */
export const explain = (e: unknown, file: string): Error => {
  const code = sqliteCode(e);
  if (code === CORRUPT || code === NOT_A_DATABASE) return new LogFileError(`${file} is damaged, or it is not a database`, { cause: e });
  return code === BUSY ? new LogFileError(`a different process has had the lock of ${file} for ${LOCK_WAIT_MS / 1000} seconds`, { cause: e })
    : e instanceof Error ? e : new Error(String(e));
};

/**
 * Reads with no lock and no other file, so a file that is refused does not change and gets no file next to it.
 * This read does not see the WAL file. While a different process writes a checkpoint, it can thus see an incomplete file.
 */
function inspect(file: string, hasWal: boolean, attempts = 3): void {
  const address = pathToFileURL(file);
  address.search = "?immutable=1";
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(address, { readOnly: true });
    checkContents(db, file);
  } catch (e) {
    if (sqliteCode(e) !== CORRUPT) throw e;
    // After a stop during a checkpoint, the two files are complete only together. The normal open decides then.
    if (hasWal) return;
    if (attempts <= 1) throw e;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    inspect(file, false, attempts - 1);
  } finally {
    db?.close();
  }
}

/** Opens the log, and makes it if it is absent. The file must be on a local disk: WAL does not operate on a network disk. */
export function openLogDatabase(file: string): DatabaseSync {
  if (!isAbsolute(file)) throw new LogFileError(`the path of the log must be absolute: ${file}`);
  ensurePrivateFolder(dirname(file));
  if (checkPrivateFile(file) === undefined) {
    for (const end of ["-wal", "-shm", "-journal"])
      if (lstatSync(`${file}${end}`, { throwIfNoEntry: false }) !== undefined && checkPrivateFile(file) === undefined)
        throw new LogFileError(`${file} is absent, but ${file}${end} exists. The log was removed or moved`);
    createLogFile(file);
  }
  // The WAL file before the main file: a process that closes the log writes the main file first.
  const hasWal = (checkPrivateFile(`${file}-wal`)?.size ?? 0) > 0;
  checkPrivateFile(`${file}-shm`);
  checkPrivateFile(`${file}-journal`);
  const size = checkPrivateFile(file)?.size ?? 0;
  // SQLite reads an empty file as a new database, and fills an incomplete last page with zeros. Neither gives an error.
  if (size === 0 || (size % PAGE_SIZE !== 0 && !hasWal)) throw new LogFileError(`${file} is damaged: a part of the file is absent`);

  let db: DatabaseSync | undefined;
  try {
    inspect(file, hasWal);
    db = new DatabaseSync(file, { timeout: LOCK_WAIT_MS, defensive: true, allowExtension: false });
    // `recursive_triggers`: without it, INSERT OR REPLACE removes a row and no trigger sees it.
    db.exec("PRAGMA synchronous = FULL; PRAGMA fullfsync = ON; PRAGMA recursive_triggers = ON;");
    checkContents(db, file);
    const settings = ["journal_mode", "synchronous", "fullfsync", "recursive_triggers"].map((name) => pragma(db as DatabaseSync, name));
    if (settings.join() !== "wal,2,1,1") throw new LogFileError(`SQLite did not accept the settings for ${file}: ${settings.join()}`);
    return db;
  } catch (e) {
    db?.close();
    throw explain(e, file);
  }
}
