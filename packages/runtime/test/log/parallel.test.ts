import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { Redactor } from "../../src/log/redaction.ts";
import { openStorage } from "../../src/log/storage.ts";
import { manyEvents } from "./child.ts";
import { newFile } from "./files.ts";
import { startChild } from "./processes.ts";

const seqs = (events: readonly unknown[]) => events.map((e) => (e as { envelope: { seq: number } }).envelope.seq);
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

// Real processes start slowly on a computer with other work.
describe("processes at the same time", { timeout: 60_000 }, () => {
  it("EVT-8 10 processes write to one run and to 10 runs: no gap and no lost event", async () => {
    const file = newFile();
    const first = openStorage(file, new Redactor());
    await first.append(manyEvents("0042", 0).events);
    first.close();
    const names = upTo(10).map((n) => `w${n}`);
    const ends = await Promise.all(names.map((n) => startChild("parallel-append", file, n, "4").ended));
    expect(ends.map((e) => [e.code, e.errors])).toEqual(names.map(() => [0, ""]));
    const storage = openStorage(file, new Redactor());
    const shared = await storage.readRun("my-co", "0042");
    expect(seqs(shared)).toEqual(upTo(41));
    expect(new Set(shared.slice(1).map((e) => (e as { envelope: { id: string } }).envelope.id))).toEqual(new Set(ends.flatMap((e) => e.lines)));
    for (const n of names) expect(seqs(await storage.readRun("my-co", n))).toEqual(upTo(5));
    storage.close();
  });

  it("EVT-5 processes that make the file at the same time use one file", async () => {
    const file = newFile();
    const names = ["a", "b", "c", "d"];
    const ends = await Promise.all(names.map((n) => startChild("parallel-append", file, n, "0").ended));
    expect(ends.map((e) => [e.code, e.errors])).toEqual(names.map(() => [0, ""]));
    const storage = openStorage(file, new Redactor());
    expect([...(await storage.listRuns("my-co"))].sort()).toEqual(names);
    storage.close();
    expect(readdirSync(dirname(file))).toEqual(["log.db"]);
  });
});
