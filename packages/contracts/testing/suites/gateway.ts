import assert from "node:assert/strict";
import { type GatewayPort, type ReserveRequest, addMoney, maximumCost, microUsd } from "../../src/index.ts";
import { type ContractSuite, contractCase } from "../contract.ts";
import { SAMPLE_PRICES } from "../samples-gateway.ts";

export interface GatewaySubject {
  readonly gateway: GatewayPort;
  /** Stops the process and starts it again with the stored reservations. */
  readonly crash: () => void;
}

const DAY = "2027-01-04";
const request = (n: number, over: Partial<ReserveRequest> = {}): ReserveRequest => ({
  run_id: "0042", call_id: `call-${n}`, model_alias: "default", max_input_tokens: 1000, max_output_tokens: 100, day: DAY, ...over,
});
const price = SAMPLE_PRICES.models.default;
assert.ok(price);
const COST = maximumCost(price, 1000, 100);
const times = (n: number) => microUsd(COST * BigInt(n));
const open = (g: GatewayPort, runs: number, daily: number, run_id = "0042") =>
  g.openRun({ run_id, person_id: "me", run_limit: times(runs), daily_limit: times(daily) });
const used = { type: "used", use: { fresh: 0, "cache-write": 0, "cache-read": 1000, output: 10 } } as const;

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
    contractCase("GW-3 the daily limit applies to all runs of the person, and a new day starts again", async ({ gateway: g }) => {
      await open(g, 9, 2, "a");
      await open(g, 9, 2, "b");
      await reserved(g, request(1, { run_id: "a" }));
      await reserved(g, request(2, { run_id: "b" }));
      assert.deepEqual(await g.reserve(request(3, { run_id: "b" })), { ok: false, reason: "daily-limit" });
      await reserved(g, request(4, { run_id: "b", day: "2027-01-05" }));
    }),
    contractCase("GW-3 parallel calls together do not go above a limit", async ({ gateway: g }) => {
      await open(g, 5, 9);
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => g.reserve(request(i))));
      assert.equal(results.filter((r) => r.ok).length, 5);
      assert.equal((await g.openReservations("0042")).length, 5);
    }),
    contractCase("GW-8 refuses a model that has no alias", async ({ gateway: g }) => {
      await open(g, 5, 9);
      assert.deepEqual(await g.reserve(request(1, { model_alias: "other" })), { ok: false, reason: "unknown-model" });
    }),
    contractCase("GW-11 a call needs a maximum number of output tokens, and the event names the price list", async ({ gateway: g }) => {
      await open(g, 5, 9);
      for (const n of [0, -1, NaN, Infinity]) assert.deepEqual(await g.reserve(request(1, { max_output_tokens: n })), { ok: false, reason: "out-of-range" });
      const r = await reserved(g, request(1));
      assert.equal(r.price_list_version, SAMPLE_PRICES.version);
      const s = await g.close(r.reservation_id, used);
      assert.ok(s.ok && "price_list_version" in s.event);
      assert.equal(s.event.price_list_version, SAMPLE_PRICES.version);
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
    contractCase("GW-10 after a crash, refuses a new call until each open reservation is closed", async ({ gateway: g, crash }) => {
      await open(g, 5, 9);
      await open(g, 5, 9, "other");
      const a = await reserved(g, request(1));
      const b = await reserved(g, request(2));
      crash();
      assert.deepEqual(await g.reserve(request(3)), { ok: false, reason: "recovery-necessary" });
      await reserved(g, request(9, { run_id: "other" }));
      const found = await g.openReservations("0042");
      assert.deepEqual(found.map((x) => x.reservation_id).sort(), [a.reservation_id, b.reservation_id].sort());
      assert.equal(found.reduce((sum, x) => addMoney(sum, x.amount), microUsd(0n)), times(2));
      await g.close(a.reservation_id, { type: "no-work" });
      assert.deepEqual(await g.reserve(request(3)), { ok: false, reason: "recovery-necessary" });
      await g.close(b.reservation_id, { type: "unknown" });
      await reserved(g, request(3));
    }),
  ],
};
