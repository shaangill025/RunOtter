// @req RUN-12
import { closeSync, openSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LogFileError, checkPrivateFile, ensurePrivateFolder, explain, isBusy } from "./database.ts";

export interface RunLock {
  release(): void;
}

/** Without this list, the memory management could close the file of a lock that the caller does not name any more. */
const held = new Set<DatabaseSync>();

/**
 * One executor for each run. The operating system gives the lock back when the process ends, also after SIGKILL, so there
 * is no process number and no clock. Undefined: a different executor has it.
 *
 * It does not prevent a write to the log: `harness stop` and the commands of a person write without it. Never delete the
 * file while the run can operate: a second process would make a new file and get a second lock.
 */
export function lockRun(file: string): RunLock | undefined {
  if (!isAbsolute(file)) throw new LogFileError(`the path of the lock must be absolute: ${file}`);
  ensurePrivateFolder(dirname(file));
  if (checkPrivateFile(file) === undefined) {
    try {
      closeSync(openSync(file, "wx", 0o600));
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
    }
    checkPrivateFile(file);
  }
  const db = new DatabaseSync(file, { timeout: 0, defensive: true });
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (e) {
    db.close();
    if (isBusy(e)) return undefined;
    throw explain(e, file);
  }
  held.add(db);
  return { release: () => { if (held.delete(db)) db.close(); } };
}
