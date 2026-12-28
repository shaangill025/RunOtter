import assert from "node:assert/strict";
import { type EvidenceMeta, type EvidencePort, hashBytes } from "../../src/index.ts";
import { type ContractSuite, contractCase } from "../contract.ts";
import { at, makeEvidence } from "../samples.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
function meta(over: Partial<EvidenceMeta> = {}): EvidenceMeta {
  const { schema_version, content_hash, size_bytes, ...rest } = makeEvidence("0042", over);
  return rest;
}

export const evidenceSuite: ContractSuite<EvidencePort> = {
  port: "evidence",
  cases: [
    contractCase("VER-7 calculates the hash of the content, and gives back the same bytes", async (s) => {
      const content = bytes("report\0ü");
      const r = await s.put(meta(), content);
      assert.ok(r.ok);
      assert.equal(r.item.content_hash, hashBytes(content));
      assert.equal(r.item.size_bytes, content.length);
      content[0] = 0;
      const read = await s.read("my-co", "0042", "ev-1");
      assert.ok(read);
      assert.equal(hashBytes(read), r.item.content_hash);
      read[0] = 0;
      assert.equal(hashBytes((await s.read("my-co", "0042", "ev-1")) ?? bytes("")), r.item.content_hash);
    }),
    contractCase("VER-4 refuses an item with no full candidate commit, and a second item with the same ID", async (s) => {
      assert.deepEqual(await s.put(meta({ candidate_sha: "abc" }), bytes("x")), { ok: false, reason: "invalid" });
      assert.equal((await s.put(meta(), bytes("x"))).ok, true);
      assert.deepEqual(await s.put(meta(), bytes("y")), { ok: false, reason: "duplicate-id" });
    }),
    contractCase("VER-13 keeps the origin and the environment as the caller stated them, and refuses an item without them", async (s) => {
      await s.put(meta({ origin: "harness", environment: "none" }), bytes("x"));
      await s.put(meta({ id: "ev-2", origin: "candidate", environment: "host" }), bytes("x"));
      assert.deepEqual((await s.list("my-co", "0042")).map((i) => [i.origin, i.environment]), [["harness", "none"], ["candidate", "host"]]);
      assert.deepEqual(await s.put(meta({ id: "ev-3", origin: "harness", environment: "host" }), bytes("x")), { ok: false, reason: "invalid" });
      for (const key of ["origin", "environment"]) {
        const rest = Object.fromEntries(Object.entries(meta({ id: "ev-3" })).filter(([k]) => k !== key));
        assert.deepEqual(await s.put(rest as unknown as EvidenceMeta, bytes("x")), { ok: false, reason: "invalid" }, key);
      }
    }),
    contractCase("VER-11 a different run or organization cannot read an item, also with the correct ID", async (s) => {
      await s.put(meta(), bytes("x"));
      assert.equal(await s.read("other-co", "0042", "ev-1"), undefined);
      assert.equal(await s.read("my-co", "0043", "ev-1"), undefined);
      assert.deepEqual(await s.list("other-co", "0042"), []);
      assert.equal((await s.list("my-co", "0042")).length, 1);
    }),
    contractCase("VER-11 removes old items, but keeps a file that a newer item uses", async (s) => {
      await s.put(meta({ created_at: at(1) }), bytes("same"));
      await s.put(meta({ id: "ev-2", created_at: at(9) }), bytes("same"));
      await s.put(meta({ id: "ev-1", org_id: "other-co", created_at: at(1) }), bytes("same"));
      assert.equal(await s.removeBefore("my-co", at(5)), 1);
      assert.equal(await s.read("my-co", "0042", "ev-1"), undefined);
      assert.deepEqual(await s.read("my-co", "0042", "ev-2"), bytes("same"));
      assert.deepEqual(await s.read("other-co", "0042", "ev-1"), bytes("same"));
    }),
  ],
};
