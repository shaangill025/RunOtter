import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { START } from "@harness/contracts/testing";
import { initOrganization } from "../src/index.ts";
import { assertProtected, createFile } from "../src/org/files.ts";
import { tempFolder } from "./samples.ts";

const part = (n: number) => `.part-00000000-0000-4000-8000-00000000000${n}`;

describe("the files of the organization", () => {
  it("SEC-1 ORG-7 a file of a different user is refused", () => {
    const own = { uid: 501, mode: 0o100600 };
    expect(() => { assertProtected("f", own, "secret", 501); }).not.toThrow();
    for (const p of ["secret", "own"] as const) expect(() => { assertProtected("f", { ...own, uid: 0 }, p, 501); }).toThrow("belongs to a different user");
  });

  it.skipIf(process.platform === "win32")("ORG-7 if the system writes only a part, there is no file with the name of the key", () => {
    const file = join(tempFolder(), "signing.pem");
    const module = fileURLToPath(new URL("../src/org/files.ts", import.meta.url));
    // The limit of the file size is one block, so the first write is short and the second one is an error.
    const code = `process.on("SIGXFSZ", () => {}); const { createFile } = await import(${JSON.stringify(module)}); createFile(${JSON.stringify(file)}, "x".repeat(5000));`;
    const r = spawnSync("/bin/sh", ["-c", 'ulimit -f 1; exec "$0" --input-type=module -e "$1"', process.execPath, code], { encoding: "utf8" });
    expect(r.stderr).toContain("EFBIG");
    expect(readdirSync(join(file, ".."))).toEqual([]);
    expect(createFile(file, "x".repeat(5000))).toBe(true);
    expect(readFileSync(file, "utf8").length).toBe(5000);
  });

  it("ORG-7 init removes the incomplete key of a process that stopped, and nothing else", () => {
    const home = join(tempFolder(), ".harness"), keys = join(home, "keys");
    for (const d of [home, keys]) mkdirSync(d, { mode: 0o700 });
    const old = new Date(Date.now() - 2 * 3_600_000);
    const names = [part(1), part(2), ".part-x", "other.pem"];
    for (const n of names) writeFileSync(join(keys, n), "text", { mode: 0o600 });
    for (const n of [part(1), ".part-x", "other.pem"]) utimesSync(join(keys, n), old, old);
    symlinkSync(join(keys, "other.pem"), join(keys, part(3)));
    mkdirSync(join(keys, part(4)));
    utimesSync(join(keys, part(4)), old, old);
    writeFileSync(join(home, part(5)), "text");
    utimesSync(join(home, part(5)), old, old);
    initOrganization({ home, org: "my-co", team: "core", person: "me", now: START });
    expect(readdirSync(keys).sort()).toEqual([part(2), part(3), part(4), ".part-x", "other.pem", "signing.pem"].sort());
    expect(lstatSync(join(keys, part(3))).isSymbolicLink()).toBe(true);
    expect(existsSync(join(home, part(5)))).toBe(false);
  });
});
