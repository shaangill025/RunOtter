import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { commit } from "@harness/contracts/testing";
import { tempFolder } from "@harness/verification/testing";
import { GITLEAKS } from "../../src/secret-scan/index.ts";
import { KEY, PLATFORM, SECRET, folder, input, never, places, program, scanner, shareProgram, useVariable } from "./program.ts";

shareProgram();

describe("the program", () => {
  it("SEC-6 the lock names the version and the archive of CI", () => {
    const ci = readFileSync(join(import.meta.dirname, "../../../../.github/workflows/ci.yml"), "utf8");
    expect(ci).toContain(`VERSION: ${GITLEAKS.version}\n          SHA256: ${GITLEAKS.archives["linux-x64"]?.slice(7) ?? "none"}`);
    expect(Object.keys(GITLEAKS.archives).sort()).toEqual(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]);
  });

  it("SEC-6 an absent, a changed, and an unknown archive start no scan", async () => {
    const { archive, lock } = program(), dir = folder({ "a.ts": "x" }), changed = join(tempFolder(), "g.tar.gz");
    copyFileSync(archive, changed);
    writeFileSync(changed, "\0", { flag: "a" });
    const results = await Promise.all([
      scanner({ archive: "/absent.tar.gz" }), scanner({ archive: changed }), scanner({ lock: GITLEAKS }), scanner({ lock: { ...lock, archives: {} } }), scanner({ archive: dir }),
    ].map(async ({ scanner: s, problems }) => [(await s.scan(input(dir), never())).result, problems.length]));
    expect(results).toEqual(Array.from({ length: 5 }, () => ["error", 1]));
  });

  it.each(["version", "crash", "partial", "zero", "report", "no-report", "blind", "moved", "other-file"])("SEC-6 a program with the defect %s gives an error, also for a clean folder", async (mode) => {
    const { scanner: s, problems } = scanner({}, mode);
    for (const files of [{ "a.ts": "x" }, { "a.ts": KEY }]) {
      const r = await s.scan(input(folder(files)), never());
      expect([r.result, r.findings, r.scanner.version]).toEqual(["error", [], "8.30.1"]);
    }
    expect(problems).toHaveLength(2);
    expect(problems.join()).not.toContain(SECRET);
  });

  it.each(["time limit", "abort"])("SEC-6 a program that does not end is stopped with its children: %s", async (how) => {
    const temporary = tempFolder(), stop = new AbortController(), dir = folder({ "a.ts": "x" });
    useVariable("TMPDIR", temporary);
    const { scanner: s, problems } = scanner(how === "abort" ? {} : { time_limit_ms: 900 }, "hang");
    if (how === "abort") setTimeout(() => { stop.abort(); }, 900);
    const start = Date.now();
    expect((await s.scan(input(dir), stop.signal)).result).toBe("error");
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(problems).toEqual(["the scan was stopped, or its time limit ended"]);
    await wait(1700);
    // The child writes the file `late` after 1.5 seconds. Nothing else stays: the copy contains the secrets.
    expect(readdirSync(temporary)).toEqual([]);
  });

  it("SEC-6 removes the copy and the report, and names the facts of the scan", async () => {
    const temporary = tempFolder(), dir = folder({ "a.ts": KEY, "sub/b.ts": "x" });
    useVariable("TMPDIR", temporary);
    const r = await scanner().scanner.scan(input(dir), never());
    expect(r).toMatchObject({ phase: "start", commit_sha: commit("c"), result: "found", scanner: { name: "gitleaks", version: "8.30.1", hash: program().lock.archives[PLATFORM] } });
    expect(readdirSync(temporary)).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(["a.ts", "sub"]);
  });

  it("SEC-6 gives the correct line in a large file and in an empty folder", async () => {
    const dir = folder({ "a.txt": `${"some text\n".repeat(60_000)}${KEY}`, "empty.txt": "" });
    mkdirSync(join(dir, "none"));
    expect(await places(scanner().scanner, dir)).toEqual(["found", ["github-pat a.txt:60001"]]);
    expect(await places(scanner().scanner, join(dir, "none"))).toEqual(["clean", []]);
  });
});
