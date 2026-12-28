import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { EvidenceMeta, EvidencePort } from "@harness/contracts";
import { at, evidenceSuite, makeEvidence, runSuite } from "@harness/contracts/testing";
import { DamagedEvidenceError, FileEvidenceStore } from "../src/index.ts";
import { tempFolder } from "../testing/index.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
function meta(over: Partial<EvidenceMeta> = {}): EvidenceMeta {
  const { schema_version, content_hash, size_bytes, ...rest } = makeEvidence("0042", over);
  return rest;
}

describe("the evidence store on the file system", () => {
  it("VER-7 passes the same suite as the fake of M0", async () => {
    const results = await runSuite<EvidencePort>(evidenceSuite, () => new FileEvidenceStore(join(tempFolder(), "s")));
    expect(results.filter((r) => !r.passed)).toEqual([]);
    expect(results.length).toBeGreaterThanOrEqual(5);
  });

  it("VER-7 a second process sees the items, and only the owner can read the files", async () => {
    const root = join(tempFolder(), "s");
    const r = await new FileEvidenceStore(root).put(meta(), bytes("x"));
    expect(await new FileEvidenceStore(root).read("my-co", "0042", "ev-1")).toEqual(bytes("x"));
    const file = join(root, "objects", r.ok ? r.item.content_hash.slice(7) : "");
    expect(readFileSync(file, "utf8")).toBe("x");
    expect(statSync(file).mode & 0o077).toBe(0);
    expect(statSync(join(root, "objects")).mode & 0o077).toBe(0);
  });

  it("VER-7 of many writers with one ID exactly one succeeds, and different IDs all succeed", async () => {
    const root = join(tempFolder(), "s");
    const same = await Promise.all(Array.from({ length: 20 }, (_, i) => new FileEvidenceStore(root).put(meta(), bytes(`v${i}`))));
    expect(same.filter((r) => r.ok)).toHaveLength(1);
    const winner = same.findIndex((r) => r.ok);
    expect(await new FileEvidenceStore(root).read("my-co", "0042", "ev-1")).toEqual(bytes(`v${winner}`));
    await Promise.all(Array.from({ length: 20 }, (_, i) => new FileEvidenceStore(root).put(meta({ id: `x-${i}` }), bytes("same"))));
    expect(await new FileEvidenceStore(root).list("my-co", "0042")).toHaveLength(21);
  });

  it("VER-7 the parts of a write that stopped are not items, and do not prevent a new write", async () => {
    const root = join(tempFolder(), "s"), store = new FileEvidenceStore(root);
    await store.put(meta(), bytes("x"));
    writeFileSync(join(store.runFolder("my-co", "0042"), "items/.part-1"), "{");
    writeFileSync(join(root, "objects/.part-2"), "half");
    expect(await store.list("my-co", "0042")).toHaveLength(1);
    expect((await store.put(meta({ id: "ev-2" }), bytes("half of it"))).ok).toBe(true);
    expect(readdirSync(join(root, "objects")).filter((n) => !n.startsWith("."))).toHaveLength(2);
  });

  it("VER-7 finds a changed or absent file, and does not give it as evidence", async () => {
    const root = join(tempFolder(), "s"), store = new FileEvidenceStore(root);
    const r = await store.put(meta(), bytes("x"));
    writeFileSync(join(root, "objects", r.ok ? r.item.content_hash.slice(7) : ""), "forged");
    await expect(store.read("my-co", "0042", "ev-1")).rejects.toThrow(DamagedEvidenceError);
  });

  it("VER-4 IDs that differ only in capital letters stay different, and an ID cannot leave the folder", async () => {
    const root = join(tempFolder(), "s"), store = new FileEvidenceStore(root);
    expect((await store.put(meta({ id: "Ev-1" }), bytes("A"))).ok).toBe(true);
    expect((await store.put(meta({ id: "ev-1" }), bytes("a"))).ok).toBe(true);
    expect(await store.read("my-co", "0042", "Ev-1")).toEqual(bytes("A"));
    expect(await store.put(meta({ id: "../../x" }), bytes("a"))).toEqual({ ok: false, reason: "invalid" });
    expect(await store.list("..", "0042")).toEqual([]);
    expect(() => store.runFolder("..", "x")).toThrow();
  });

  it("VER-11 removes the files that no item uses after the waiting time, but not before", async () => {
    const root = join(tempFolder(), "s");
    const r = await new FileEvidenceStore(root).put(meta({ created_at: at(1) }), bytes("x"));
    const file = join(root, "objects", r.ok ? r.item.content_hash.slice(7) : "");
    expect(await new FileEvidenceStore(root).removeBefore("my-co", at(5))).toBe(1);
    expect(existsSync(file)).toBe(true);
    expect(await new FileEvidenceStore(root, 0).removeBefore("my-co", at(5))).toBe(0);
    expect(existsSync(file)).toBe(false);
  });
});
