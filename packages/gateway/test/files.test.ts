import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SAMPLE_MODELS } from "@harness/contracts/testing";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { parseModels, readCredential, readModels } from "../src/index.ts";
import { Ledger } from "../src/ledger.ts";
import { doNotWaitForDisk } from "./tools/disk.ts";
import { guardNetwork } from "./tools/guard.ts";
import { PROVIDER_KEY, temporaryFolder } from "./tools/setup.ts";

doNotWaitForDisk();
guardNetwork();

describe("models.yaml", () => {
  it("GW-6 GW-8 GW-11 reads the aliases with their snapshot, data label, and price list version", () => {
    const file = join(temporaryFolder(), "models.yaml");
    writeFileSync(file, stringify(SAMPLE_MODELS));
    expect(readModels(file)).toEqual(SAMPLE_MODELS);
  });
  it("GW-11 refuses a price list with a missing row, a repeated alias, and a newer version", () => {
    const text = stringify(SAMPLE_MODELS);
    expect(() => parseModels(text.replace(/^ +cache-write: .*\n/m, ""))).toThrow(/cache-write/);
    expect(() => parseModels(text.replace("  other:", "  default:"))).toThrow(/not correct YAML/);
    expect(() => parseModels(text.replace("schema_version: 1", "schema_version: 2"))).toThrow(/not supported/);
    expect(() => parseModels(text.replace("snapshot: sample-model-1\n", "snapshot: [a, b]\n"))).toThrow(/snapshot/);
  });
});

describe("the credentials", () => {
  const folder = (value = `${PROVIDER_KEY}\n`, mode = 0o600) => {
    const at = join(temporaryFolder(), "credentials");
    mkdirSync(at, { mode: 0o700 });
    writeFileSync(join(at, "sample"), value, { mode });
    return at;
  };
  it("GW-2 reads a key from a private file, without its line end", () => {
    expect(readCredential(folder(), "sample")).toBe(PROVIDER_KEY);
  });
  it("GW-2 refuses a wide mode, a link, a wrong name, a wrong content, and a folder in a repository", () => {
    expect(() => readCredential(folder(undefined, 0o640), "sample")).toThrow(/permission/);
    const wide = folder();
    chmodSync(wide, 0o755);
    expect(() => readCredential(wide, "sample")).toThrow(/permission/);
    const linked = folder();
    symlinkSync(join(linked, "sample"), join(linked, "link"));
    expect(() => readCredential(linked, "link")).toThrow(/link/);
    for (const name of ["../sample", "", "absent"]) expect(() => readCredential(linked, name)).toThrow();
    for (const value of ["short", `${PROVIDER_KEY}\nsecond line`, "with a space in it"]) {
      expect(() => readCredential(folder(value), "sample")).toThrow(/one line/);
    }
    const inside = folder();
    mkdirSync(join(inside, "..", ".git"));
    expect(() => readCredential(inside, "sample")).toThrow(/repository/);
  });
});

describe("the file of the ledger", () => {
  it("GW-3 is private, and a link, a wide mode, and a newer version are refused with no write", () => {
    const at = temporaryFolder();
    const file = join(at, "budget.db");
    new Ledger(file).close();
    new Ledger(file).close();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    symlinkSync(file, join(at, "link.db"));
    expect(() => new Ledger(join(at, "link.db"))).toThrow();
    chmodSync(file, 0o644);
    expect(() => new Ledger(file)).toThrow(/permission/);
    chmodSync(file, 0o600);
    const db = new DatabaseSync(file);
    db.exec("PRAGMA user_version = 2; PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    const before = readFileSync(file);
    expect(() => new Ledger(file)).toThrow(/newer version/);
    expect(readFileSync(file).equals(before)).toBe(true);
  });
  it("GW-10 a second opening in one process keeps the lock of the first one, so a different process cannot use the file alone", () => {
    const file = join(temporaryFolder(), "budget.db");
    const first = new Ledger(file);
    const second = new Ledger(file);
    // This change is possible only if no other connection has the file open.
    const script = `const d = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
      try { d.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT"); console.log("changed"); } catch (e) { console.log(e.message); }`;
    const change = () => execFileSync(process.execPath, ["-e", script, file], { encoding: "utf8", env: {} }).trim();
    expect(change()).toBe("database is locked");
    second.close();
    first.close();
    expect(change()).toBe("changed");
  });
});
