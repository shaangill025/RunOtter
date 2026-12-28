import { chmodSync, statSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { lockRun } from "../../src/log/lock.ts";
import { newFile } from "./files.ts";
import { startChild } from "./processes.ts";

// Real processes start slowly on a computer with other work.
describe("one executor for each run", { timeout: 60_000 }, () => {
  it("RUN-12 a second process is refused, and gets the lock after SIGKILL of the first", async () => {
    const file = newFile();
    const first = startChild("lock", file);
    expect(await first.line("")).toBe("locked");
    const second = startChild("lock", file);
    expect(await second.line("")).toBe("refused");
    expect(lockRun(file)).toBeUndefined();
    second.process.kill("SIGKILL");
    first.process.kill("SIGKILL");
    await Promise.all([first.ended, second.ended]);
    const lock = lockRun(file);
    expect(lock).toBeDefined();
    lock?.release();
  });

  it("RUN-12 the lock is for one run, also in one process, and ends with its release", () => {
    const file = newFile();
    const other = join(dirname(file), "other", "lock.db");
    const lock = lockRun(file);
    expect(lock).toBeDefined();
    expect(lockRun(file)).toBeUndefined();
    const second = lockRun(other);
    expect(second).toBeDefined();
    lock?.release();
    lock?.release();
    const again = lockRun(file);
    expect(again).toBeDefined();
    again?.release();
    second?.release();
  });

  it("RUN-12 refuses a link and a mode that is too wide", () => {
    const file = newFile();
    lockRun(file)?.release();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    symlinkSync(file, `${file}.link`);
    expect(() => lockRun(`${file}.link`)).toThrow("A link is not permitted");
    chmodSync(file, 0o666);
    expect(() => lockRun(file)).toThrow("0600");
    expect(() => lockRun("lock.db")).toThrow("absolute");
  });
});
