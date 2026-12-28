import assert from "node:assert/strict";
import { type BudgetEvent, type BudgetJournal, type GatewayNotice, type GatewayPort, type ReserveRequest, type RunAccess, actualCost, maximumCost, microUsd } from "../../src/index.ts";
import { type ContractSuite, contractCase } from "../contract.ts";
import { SAMPLE_MODELS, samplePrice } from "../samples-gateway.ts";

/** The gateway uses `SAMPLE_MODELS`. */
export interface GatewaySubject {
  readonly gateway: GatewayPort;
  readonly journal: BudgetJournal;
  /** What the gateway told the run control. */
  readonly notices: readonly GatewayNotice[];
  /** Executes this function one time, immediately before the next append to the journal. */
  readonly beforeAppend: (f: () => Promise<void>) => void;
  readonly nextDay: () => void;
  /** The log gives the run an end state. The gateway does not know it. */
  readonly endRun: (runId: string) => void;
  /** Stops the process and starts it again with the stored reservations. */
  readonly crash: () => void;
  /** A different process with the same ledger and journal, for example `harness stop`. It did not open the run. */
  readonly otherProcess: () => GatewayPort;
}

const request = (n: number, over: Partial<ReserveRequest> = {}): ReserveRequest => ({
  run_id: "0042", call_id: `call-${n}`, model_alias: "default", max_input_tokens: 1000, max_output_tokens: 100, ...over,
});
const COST = maximumCost(samplePrice(), 1000, 100);
const times = (n: number) => microUsd(COST * BigInt(n));
export const makeAccess = (runs: number, daily: number, run_id = "0042", over: Partial<RunAccess> = {}): RunAccess =>
  ({ run_id, person_id: "me", run_limit: times(runs), daily_limit: times(daily), models: ["default"], server_tools: [], revocations: [], ...over });
const open = (g: GatewayPort, runs: number, daily: number, run_id = "0042") => g.openRun(makeAccess(runs, daily, run_id));
const used = { type: "used", use: { fresh: 0, "cache-write": 0, "cache-read": 1000, output: 10 } } as const;
const typesOf = (events: readonly BudgetEvent[]) => events.map((e) => e.type);

async function reserved(g: GatewayPort, r: ReserveRequest) {
  const result = await g.reserve(r);
  assert.ok(result.ok, JSON.stringify(result));
  return result.event;
}

export const gatewaySuite: ContractSuite<GatewaySubject> = {
  port: "gateway",
  cases: [
    contractCase("GW-2 each run gets its own key", async ({ gateway: g }) => {
      const a = await open(g, 1, 9, "a");
      const b = await open(g, 1, 9, "b");
      assert.notEqual(a.run_key, b.run_key);
      assert.deepEqual(await g.reserve(request(1, { run_id: "c" })), { ok: false, reason: "unknown-run" });
    }),
    contractCase("GW-3 reserves the maximum cost, and refuses a call above the limit of the run", async ({ gateway: g }) => {
      await open(g, 2, 9);
      assert.equal((await reserved(g, request(1))).amount_microusd, COST.toString());
      await reserved(g, request(2));
      assert.deepEqual(await g.reserve(request(3)), { ok: false, reason: "run-limit" });
    }),
    contractCase("GW-3 the daily limit applies to all runs of the person, and a new day starts again", async ({ gateway: g, nextDay }) => {
      await open(g, 9, 2, "a");
      await open(g, 9, 2, "b");
      await reserved(g, request(1, { run_id: "a" }));
      await reserved(g, request(2, { run_id: "b" }));
      assert.deepEqual(await g.reserve(request(3, { run_id: "b" })), { ok: false, reason: "daily-limit" });
      nextDay();
      await reserved(g, request(4, { run_id: "b" }));
    }),
    contractCase("GW-3 parallel calls together do not go above a limit", async ({ gateway: g }) => {
      await open(g, 5, 9);
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => g.reserve(request(i))));
      assert.equal(results.filter((r) => r.ok).length, 5);
      assert.equal((await g.openReservations("0042")).length, 5);
    }),
    contractCase("GW-8 refuses a model that has no alias", async ({ gateway: g }) => {
      await open(g, 5, 9);
      assert.deepEqual(await g.reserve(request(1, { model_alias: "none" })), { ok: false, reason: "unknown-model" });
    }),
    contractCase("GW-11 a call needs a maximum number of output tokens, and the event names the price list", async ({ gateway: g }) => {
      await open(g, 5, 9);
      for (const n of [0, -1, NaN, Infinity]) assert.deepEqual(await g.reserve(request(1, { max_output_tokens: n })), { ok: false, reason: "out-of-range" });
      const r = await reserved(g, request(1));
      assert.equal(r.price_list_version, SAMPLE_MODELS.price_list_version);
      const s = await g.close(r.reservation_id, used);
      assert.ok(s.ok && "price_list_version" in s.event);
      assert.equal(s.event.price_list_version, SAMPLE_MODELS.price_list_version);
    }),
    contractCase("GW-9 settles the actual cost and releases the remainder for the next call", async ({ gateway: g }) => {
      await open(g, 1, 9);
      const r = await reserved(g, request(1));
      assert.equal((await g.reserve(request(2))).ok, false);
      const s = await g.close(r.reservation_id, used);
      assert.ok(s.ok && "released_microusd" in s.event && s.event.certain);
      assert.equal(BigInt(s.event.amount_microusd) + BigInt(s.event.released_microusd), COST);
      assert.ok(BigInt(s.event.amount_microusd) < COST);
      assert.equal((await g.reserve(request(3, { max_input_tokens: 1, max_output_tokens: 1 }))).ok, true);
      assert.deepEqual(await g.close(r.reservation_id, used), { ok: false, reason: "unknown-reservation" });
    }),
    contractCase("GW-9 releases the full reservation if the provider did no work", async ({ gateway: g }) => {
      await open(g, 1, 1);
      const r = await reserved(g, request(1));
      const s = await g.close(r.reservation_id, { type: "no-work" });
      assert.ok(s.ok && !("released_microusd" in s.event));
      assert.equal(s.event.amount_microusd, COST.toString());
      await reserved(g, request(2));
    }),
    contractCase("GW-9 settles the full reservation if the cost is not certain, and a reconciliation corrects it", async ({ gateway: g }) => {
      await open(g, 1, 1);
      const r = await reserved(g, request(1));
      const s = await g.close(r.reservation_id, { type: "unknown" });
      assert.ok(s.ok && "released_microusd" in s.event);
      assert.deepEqual([s.event.certain, s.event.amount_microusd, s.event.released_microusd], [false, COST.toString(), "0"]);
      assert.equal((await g.reserve(request(2, { max_input_tokens: 1, max_output_tokens: 1 }))).ok, false);
      const c = await g.reconcile(r.reservation_id, "evt-9", used.use);
      assert.ok(c.ok);
      assert.equal(c.event.settled_event_id, "evt-9");
      assert.ok(BigInt(c.event.difference_microusd) < 0n);
      assert.equal((await g.reserve(request(3, { max_input_tokens: 1, max_output_tokens: 1 }))).ok, true);
      assert.deepEqual(await g.reconcile(r.reservation_id, "evt-9", used.use), { ok: false, reason: "unknown-reservation" });
    }),
    contractCase("GW-10 after a crash, the run gets no call before openRun ended each open reservation", async ({ gateway: g, crash }) => {
      await open(g, 2, 2);
      const a = await reserved(g, request(1));
      crash();
      const r = await g.reserve(request(3));
      // A new process does not know the run. A process that keeps the runs knows that the reservation is an old one.
      assert.ok(!r.ok && ["recovery-necessary", "unknown-run"].includes(r.reason));
      assert.deepEqual((await g.openReservations("0042")).map((x) => x.reservation_id), [a.reservation_id]);
      await open(g, 2, 2);
      await reserved(g, request(4));
      await reserved(g, request(5));
      assert.deepEqual(await g.reserve(request(6)), { ok: false, reason: "run-limit" });
    }),
    contractCase("GW-10 opens a run again only after each reservation of before the crash is ended", async ({ gateway: g, journal, crash }) => {
      await open(g, 5, 9);
      const a = await reserved(g, request(1));
      const b = await reserved(g, request(2));
      assert.equal(await g.beginSend(b.reservation_id), true);
      crash();
      await open(g, 5, 9);
      assert.deepEqual(await g.openReservations("0042"), []);
      const log = await journal.read("0042");
      assert.deepEqual(typesOf(log), ["budget.reserved", "budget.reserved", "budget.released", "budget.settled"]);
      const [, , released, settled] = log;
      assert.ok(released?.type === "budget.released" && released.payload.reservation_id === a.reservation_id);
      assert.ok(settled?.type === "budget.settled" && !settled.payload.certain && settled.payload.amount_microusd === COST.toString());
      await reserved(g, request(3));
    }),
    contractCase("GW-6 POL-17 permits only the aliases of the snapshot, without the removed models and keys", async ({ gateway: g }) => {
      await g.openRun(makeAccess(9, 9, "a"));
      assert.deepEqual(await g.reserve(request(1, { run_id: "a", model_alias: "other" })), { ok: false, reason: "model-not-permitted" });
      await g.openRun(makeAccess(9, 9, "b", { models: ["default", "other"], revocations: [{ revocation_id: "r1", effect: { type: "remove-model", model: "other" } }] }));
      assert.deepEqual(await g.reserve(request(2, { run_id: "b", model_alias: "other" })), { ok: false, reason: "model-not-permitted" });
      const before = await reserved(g, request(3, { run_id: "b" }));
      await g.revoke("b", { revocation_id: "r2", effect: { type: "remove-key", key_id: "sample-provider" } });
      assert.deepEqual(await g.reserve(request(4, { run_id: "b" })), { ok: false, reason: "model-not-permitted" });
      assert.equal((await g.close(before.reservation_id, used)).ok, true);
      await reserved(g, request(5, { run_id: "a" }));
    }),
    contractCase("GW-11 refuses a maximum output above the one of the alias", async ({ gateway: g }) => {
      await g.openRun(makeAccess(1000, 1000));
      assert.deepEqual(await g.reserve(request(1, { max_output_tokens: 8001 })), { ok: false, reason: "out-of-range" });
    }),
    contractCase("GW-10 the journal has the same events that the operations give", async ({ gateway: g, journal }) => {
      await open(g, 5, 9);
      const r = await reserved(g, request(1));
      await g.beginSend(r.reservation_id);
      const s = await g.close(r.reservation_id, { type: "unknown" });
      assert.ok(s.ok);
      const c = await g.reconcile(r.reservation_id, "evt-9", used.use);
      assert.ok(c.ok);
      assert.deepEqual((await journal.read("0042")).map((e) => e.payload), [r, s.event, c.event]);
    }),
    contractCase("RUN-13 if the log refuses the reservation, nothing is reserved and nothing can be sent", async ({ gateway: g, journal, endRun }) => {
      await open(g, 1, 1);
      endRun("0042");
      assert.deepEqual(await g.reserve(request(1)), { ok: false, reason: "log-refused" });
      assert.deepEqual(await g.openReservations("0042"), []);
      assert.deepEqual(await journal.read("0042"), []);
      // The day budget is free again for a different run.
      await open(g, 1, 1, "b");
      await reserved(g, request(2, { run_id: "b" }));
    }),
    contractCase("RUN-13 a different process ends the reservations of a run, also a second time", async ({ gateway: g, journal, endRun, otherProcess }) => {
      await open(g, 5, 9);
      await open(g, 5, 9, "b");
      const a = await reserved(g, request(1));
      const b = await reserved(g, request(2));
      const c = await reserved(g, request(3, { run_id: "b" }));
      await g.beginSend(b.reservation_id);
      endRun("0042");
      const stop = otherProcess();
      await stop.closeRun("0042");
      const log = await journal.read("0042");
      assert.deepEqual(typesOf(log), ["budget.reserved", "budget.reserved", "budget.released", "budget.settled"]);
      await stop.closeRun("0042");
      assert.deepEqual(await journal.read("0042"), log);
      // The first process learns at its next step that the reservation ended.
      assert.equal(await g.beginSend(a.reservation_id), false);
      assert.deepEqual(await g.close(b.reservation_id, used), { ok: false, reason: "unknown-reservation" });
      assert.deepEqual((await g.openReservations("b")).map((x) => x.reservation_id), [c.reservation_id]);
    }),
    contractCase("GW-2 after closeRun, the run accepts no call", async ({ gateway: g }) => {
      await open(g, 5, 9);
      await g.closeRun("0042");
      assert.deepEqual(await g.reserve(request(1)), { ok: false, reason: "unknown-run" });
    }),
    contractCase("GW-1 the server has a local address, and a start and a stop can be repeated", async ({ gateway: g }) => {
      const { base_url } = await g.start();
      assert.equal(new URL(base_url).hostname, "127.0.0.1");
      await g.stop();
      await g.stop();
      await g.start();
      await g.stop();
    }),
    contractCase("GW-10 a reservation that a different process closed before its event has an end in the log", async ({ gateway: g, journal, beforeAppend, otherProcess }) => {
      await open(g, 5, 9);
      beforeAppend(() => otherProcess().closeRun("0042"));
      assert.equal((await g.reserve(request(1))).ok, false);
      assert.deepEqual(typesOf(await journal.read("0042")), ["budget.reserved", "budget.released"]);
      assert.deepEqual(await g.openReservations("0042"), []);
    }),
    contractCase("GW-3 a cost above the reservation is settled in full, and blocks the alias", async ({ gateway: g, notices }) => {
      await g.openRun(makeAccess(1000, 1000, "0042", { models: ["default", "other"] }));
      const r = await reserved(g, request(1));
      const s = await g.close(r.reservation_id, { type: "used", use: { ...used.use, output: 5000 } });
      assert.ok(s.ok && BigInt(s.event.amount_microusd) > COST);
      assert.deepEqual(await g.reserve(request(2)), { ok: false, reason: "model-blocked" });
      assert.deepEqual(notices, [{ type: "model-blocked", run_id: "0042", model_alias: "default", cause: "cost-above-reservation" }]);
      const later = await reserved(g, request(3, { model_alias: "other" }));
      // The same applies if the gateway learns the cost only at the reconciliation.
      await g.close(later.reservation_id, { type: "unknown" });
      assert.equal((await g.reconcile(later.reservation_id, "evt-9", { ...used.use, output: 5000 })).ok, true);
      assert.deepEqual(await g.reserve(request(4, { model_alias: "other" })), { ok: false, reason: "model-blocked" });
      assert.equal(notices.length, 2);
    }),
    contractCase("GW-8 a different model gets the highest price, and blocks the alias", async ({ gateway: g, notices }) => {
      await g.openRun(makeAccess(1000, 1000, "0042", { models: ["default", "other"] }));
      const end = { ...used, reported_model: SAMPLE_MODELS.aliases["other"]?.snapshot ?? "" };
      const same = await reserved(g, request(1, { model_alias: "other" }));
      const cheap = await g.close(same.reservation_id, end);
      const r = await reserved(g, request(2, { model_alias: "other" }));
      const high = await g.close(r.reservation_id, { ...used, use: { ...used.use, "cache-read": 0, output: 100 }, reported_model: "sample-model-9" });
      assert.ok(cheap.ok && high.ok);
      assert.equal(high.event.amount_microusd, actualCost(samplePrice(), { ...used.use, "cache-read": 0, output: 100 }).toString());
      assert.deepEqual(notices.map((n) => n.type === "model-blocked" && [n.model_alias, n.cause]), [["other", "different-model"]]);
      assert.deepEqual(await g.reserve(request(3, { model_alias: "other" })), { ok: false, reason: "model-blocked" });
    }),
    contractCase("GW-3 tells the run control which limit refused a call", async ({ gateway: g, notices }) => {
      await open(g, 1, 9);
      await open(g, 9, 1, "b");
      await reserved(g, request(1));
      await g.reserve(request(2));
      await g.reserve(request(3, { run_id: "b" }));
      assert.deepEqual(notices, [{ type: "limit", run_id: "0042", limit: "cost" }, { type: "limit", run_id: "b", limit: "daily_cost" }]);
    }),
  ],
};
