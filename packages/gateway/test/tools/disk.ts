import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll } from "vitest";

/** The tests do not examine a loss of power, so they do not wait for the disk. All other settings of the ledger stay. */
export function doNotWaitForDisk(): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const original = DatabaseSync.prototype.exec;
  beforeAll(() => {
    DatabaseSync.prototype.exec = function (sql) { original.call(this, sql.replace("synchronous = FULL", "synchronous = OFF").replace("fullfsync = ON", "fullfsync = OFF")); };
  });
  afterAll(() => { DatabaseSync.prototype.exec = original; });
}
