import assert from "node:assert/strict";
import { type HarnessEvent, type StoragePort, eventFormat, rebuildRun, zEvent } from "../../src/index.ts";
import { type ContractSuite, contractCase } from "../contract.ts";
import { HISTORIES } from "../run-driver.ts";
import { RunLog, at, hash } from "../samples.ts";

const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));
const ok = { ok: true, repeated: false } as const;
const revocation = (id: string, orgId: string, teamId?: string): HarnessEvent =>
  zEvent.parse({
    envelope: {
      id, schema_version: 1, ts: at(0), type: "revocation.added", org_id: orgId,
      ...(teamId === undefined ? { scope: "organization" } : { scope: "team", team_id: teamId }),
    },
    payload: { revocation_id: id, effect: { type: "remove-model", model: "default" } },
  });

export const storageSuite: ContractSuite<StoragePort> = {
  port: "storage",
  cases: [
    contractCase("EVT-1 gives back the events as they were stored, and a caller cannot change them", async (s) => {
      const { log } = HISTORIES.merged();
      const expected = plain(log.events);
      assert.deepEqual(await s.append(log.events), ok);
      const first = log.events[0];
      if (first) first.envelope.actor_id = "changed-after-append";
      const read = await s.readRun("my-co", "0042");
      assert.deepEqual(plain(read), expected);
      try {
        (read as { envelope: { actor_id: string } }[]).forEach((e) => (e.envelope.actor_id = "changed-after-read"));
      } catch {
        // A frozen object is also correct.
      }
      assert.deepEqual(plain(await s.readRun("my-co", "0042")), expected);
      assert.equal(rebuildRun(await s.readRun("my-co", "0042")).state, "merged");
    }),
    contractCase("EVT-8 refuses a sequence number that exists, a gap, and a start that is not 1", async (s) => {
      const { events } = HISTORIES.planning().log;
      assert.deepEqual(await s.append(events.slice(1, 2)), { ok: false, reason: "sequence" });
      assert.deepEqual(await s.append(events.slice(0, 2)), ok);
      assert.deepEqual(await s.append(events.slice(3, 4)), { ok: false, reason: "sequence" });
      const other = new RunLog().created().make("action.completed", { action_digest: hash("a"), duration_ms: 1 }, { id: "other", seq: 2 });
      assert.deepEqual(await s.append([other]), { ok: false, reason: "sequence" });
      assert.equal((await s.readRun("my-co", "0042")).length, 2);
    }),
    contractCase("EVT-8 parallel writers: exactly one gets each sequence number", async (s) => {
      const log = new RunLog().created();
      await s.append(log.events);
      const attempts = Array.from({ length: 10 }, (_, i) =>
        log.make("run.state", { from: "created", to: "preparing", cause: "started", detail: `writer ${i}` }, { id: `w-${i}` }));
      const results = await Promise.all(attempts.map((e) => s.append([e])));
      assert.equal(results.filter((r) => r.ok).length, 1);
      assert.equal((await s.readRun("my-co", "0042")).length, 2);
    }),
    contractCase("EVT-1 appends all events or none", async (s) => {
      const { events } = HISTORIES.running().log;
      const withGap = [...events.slice(0, 3), ...events.slice(4)];
      assert.deepEqual(await s.append(withGap), { ok: false, reason: "sequence" });
      assert.deepEqual(await s.readRun("my-co", "0042"), []);
      assert.deepEqual(await s.listRuns("my-co"), []);
      assert.deepEqual(await s.append(events), ok);
    }),
    contractCase("EVT-1 refuses events that are not valid, and events of two runs in one append", async (s) => {
      const a = new RunLog("a").created().events;
      const b = new RunLog("b").created().events;
      assert.deepEqual(await s.append([...a, ...b]), { ok: false, reason: "invalid" });
      const bad = plain(a[0]) as { payload: object };
      bad.payload = { to: "created" };
      assert.deepEqual(await s.append([bad as unknown as HarnessEvent]), { ok: false, reason: "invalid" });
      assert.deepEqual(await s.append([]), ok);
      assert.deepEqual(await s.listRuns("my-co"), []);
    }),
    contractCase("RUN-12 the same event with the same idempotency key has one effect", async (s) => {
      const log = new RunLog().created();
      await s.append(log.events);
      const e = log.make("run.state", { from: "created", to: "preparing", cause: "started" }, { idempotency_key: "start-1" });
      assert.deepEqual(await s.append([e]), ok);
      assert.deepEqual(await s.append([e]), { ok: true, repeated: true });
      const different = log.make("run.state", { from: "created", to: "failed", cause: "error" }, { id: "x", idempotency_key: "start-1" });
      assert.deepEqual(await s.append([different]), { ok: false, reason: "idempotency-conflict" });
      assert.equal((await s.readRun("my-co", "0042")).length, 2);
    }),
    contractCase("EVT-1 refuses a second event with the same ID", async (s) => {
      const log = new RunLog().created();
      await s.append(log.events);
      const e = log.make("run.state", { from: "created", to: "preparing", cause: "started" }, { id: log.events[0]?.envelope.id });
      assert.deepEqual(await s.append([e]), { ok: false, reason: "duplicate-id" });
    }),
    contractCase("EVT-10 after run.finalized, accepts only outcome and budget.reconciled", async (s) => {
      const log = HISTORIES.merged().log.finalize();
      assert.deepEqual(await s.append(log.events), ok);
      const late = log.make("action.completed", { action_digest: hash("a"), duration_ms: 1 }, { id: "late" });
      assert.deepEqual(await s.append([late]), { ok: false, reason: "finalized" });
      const n = log.events.length;
      log.add("outcome", { outcome: "revert" }).add("budget.reconciled", { settled_event_id: "e", difference_microusd: "0", price_list_version: "1" });
      assert.deepEqual(await s.append(log.events.slice(n)), ok);
    }),
    contractCase("EVT-10 refuses an event after run.finalized in the same append", async (s) => {
      const log = HISTORIES.merged().log.finalize();
      const late = log.make("action.completed", { action_digest: hash("a"), duration_ms: 1 });
      assert.deepEqual(await s.append([...log.events, late]), { ok: false, reason: "finalized" });
      assert.deepEqual(await s.readRun("my-co", "0042"), []);
    }),
    contractCase("ORG-1 two organizations with the same run ID do not see each other", async (s) => {
      const a = HISTORIES.planning().log.events;
      const b = new RunLog("0042", "other-co").created().events;
      assert.deepEqual(await s.append(a), ok);
      assert.deepEqual(await s.append(b), ok);
      assert.equal((await s.readRun("my-co", "0042")).length, a.length);
      assert.equal((await s.readRun("other-co", "0042")).length, 1);
      assert.deepEqual(await s.readRun("third-co", "0042"), []);
      assert.deepEqual(await s.listRuns("third-co"), []);
      for (const e of await s.readRun("other-co", "0042")) assert.equal(eventFormat.read(e).envelope.org_id, "other-co");
    }),
    contractCase("ORG-1 shared events are visible in their organization and team only", async (s) => {
      for (const e of [revocation("r1", "my-co"), revocation("r2", "my-co", "core"), revocation("r3", "my-co", "web"), revocation("r4", "other-co")])
        assert.deepEqual(await s.append([e]), ok);
      const ids = async (org: string, team?: string) => (await s.readShared(org, team)).map((e) => eventFormat.read(e).envelope.id);
      assert.deepEqual(await ids("my-co"), ["r1"]);
      assert.deepEqual(await ids("my-co", "core"), ["r1", "r2"]);
      assert.deepEqual(await ids("other-co", "core"), ["r4"]);
    }),
    contractCase("EVT-1 lists the runs in the order of their first event", async (s) => {
      for (const id of ["b", "a", "c"]) await s.append(new RunLog(id).created().events);
      assert.deepEqual(await s.listRuns("my-co"), ["b", "a", "c"]);
    }),
  ],
};
