import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BudgetEvent, emptyRedactionHook, maximumCost, microUsd } from "@harness/contracts";
import { FakeBudgetJournal, SAMPLE_MODELS, START, ScriptedProvider, makeAccess, samplePrice } from "@harness/contracts/testing";
import { describe, expect, it, onTestFinished } from "vitest";
import { LocalGateway } from "../src/index.ts";
import { Ledger } from "../src/ledger.ts";
import { doNotWaitForDisk } from "./tools/disk.ts";
import { guardNetwork, refused } from "./tools/guard.ts";
import { PROVIDER_KEY, RICH, bodyFor, disagreements, makeEnv, modelsAt, post, stream, temporaryFolder } from "./tools/setup.ts";
import { startWorker } from "./tools/worker-client.ts";

doNotWaitForDisk();
guardNetwork();

const FORMAT = "anthropic-messages";
const SENT_SIZE = Buffer.byteLength(JSON.stringify({ ...bodyFor(FORMAT), service_tier: "standard_only", inference_geo: "sample", model: "sample-model-1" }));
const CALL_COST = maximumCost(samplePrice(), SENT_SIZE, 100);

async function startProvider(count: number, more: object = {}) {
  const provider = new ScriptedProvider(Array.from({ length: count }, () => stream(FORMAT, {}, more)));
  const { base_url } = await provider.start();
  return { provider, models: modelsAt(base_url) };
}
/** In some tests no call can come to the provider. An unexpected call is always an error. */
const stopProvider = (provider: ScriptedProvider) => provider.stop().catch((e: unknown) => { if (!(e instanceof Error) || !/^\d+ steps of the script did not occur$/.test(e.message)) throw e; });

describe("parallel calls from more than one process", () => {
  it("GW-3 four processes with one daily budget: 100 calls start together, and exactly 10 are sent", async () => {
    const ledger_file = join(temporaryFolder(), "budget.db");
    const { provider, models } = await startProvider(10, { packet_bytes: 200, delay_ms: 300 });
    const journal = new FakeBudgetJournal();
    // The start of the processes is also a parallel first use of the file.
    const runs = await Promise.all(["a", "b", "c", "d"].map(async (run_id) => {
      const worker = await startWorker({ ledger_file, models, now: START, credential: PROVIDER_KEY }, journal);
      return { run_id, ...(await worker.open({ ...RICH, run_id, daily_limit: microUsd(CALL_COST * 11n - 1n) })) };
    }));
    const answers = await Promise.all(runs.flatMap((r) => Array.from({ length: 25 }, () => post(r.base_url, FORMAT, r.run_key, bodyFor(FORMAT)))));
    expect(answers.map((a) => a.status).filter((s) => s !== 429)).toEqual(Array(10).fill(200));
    expect(provider.requests).toHaveLength(10);
    for (const { run_id } of runs) expect(disagreements(ledger_file, run_id, await journal.read(run_id))).toEqual([]);
    await provider.stop();
  });

  it("GW-3 four processes with one run and one day: exactly 10 of 100 reservations are possible, and a new day starts again", async () => {
    const ledger_file = join(temporaryFolder(), "budget.db");
    const setup = new Ledger(ledger_file);
    setup.openRun("0042", "opening", START + 1e9);
    setup.close();
    const alias = SAMPLE_MODELS.aliases["default"];
    if (alias === undefined) throw new Error("no alias");
    const journal = new FakeBudgetJournal();
    const template = { run_id: "0042", opening: "opening", person_id: "me", call_id: "c", model_alias: "default", alias, price_list_version: "1" };
    const count = async (run_id: string, now: number) => {
      const workers = await Promise.all([1, 2, 3, 4].map(() => startWorker({ ledger_file, models: SAMPLE_MODELS, now, credential: PROVIDER_KEY }, journal)));
      const results = await Promise.all(workers.map((w) => w.order({ do: "reserve", count: 25, amount: "10", limit: "109", template: { ...template, run_id } })));
      return (results as number[]).reduce((a, b) => a + b);
    };
    expect(await count("0042", START)).toBe(10);
    const next = new Ledger(ledger_file);
    next.openRun("0043", "opening-2", START + 1e9);
    const tryNext = (now: number) => next.reserve({ ...template, id: `n-${now}`, run_id: "0043", opening: "opening-2", amount: microUsd(10n) }, { run_limit: microUsd(109n), daily_limit: microUsd(109n) }, () => now);
    expect([tryNext(START), tryNext(START + 86_400_000)]).toEqual(["daily-limit", undefined]);
    next.close();
  });
});

/** Each place between two steps of a call. */
const POINTS = [
  "ledger.reserve", "append budget.reserved", "ledger.beginSend", "stream.push", "ledger.end", "append budget.settled", "append model.call",
].flatMap((p) => [`before ${p}`, `after ${p}`]);
const BEFORE_SENDING = POINTS.slice(0, POINTS.indexOf("after ledger.beginSend"));

/** A few processes at the same time. */
const GROUPS = Array.from({ length: Math.ceil(POINTS.length / 4) }, (_, i) => [POINTS.slice(i * 4, i * 4 + 4)] as const);

async function live(at: string, effect: "kill" | "pause") {
  const folder = temporaryFolder();
  const ledger_file = join(folder, "budget.db");
  const signal = join(folder, "point");
  const { provider, models } = await startProvider(1);
  const journal = new FakeBudgetJournal();
  const worker = await startWorker({ ledger_file, models, now: START, credential: PROVIDER_KEY, point: { at, effect, signal } }, journal);
  const { base_url, run_key } = await worker.open(RICH);
  const call = post(base_url, FORMAT, run_key, bodyFor(FORMAT)).catch(() => undefined);
  const config = { models, redact: emptyRedactionHook, journal, now: () => START, notify: () => undefined };
  // This process has no server and did not open the run, as `harness stop`.
  const other = new LocalGateway(config, { ledger_file, credential: () => PROVIDER_KEY, note: () => undefined });
  onTestFinished(() => other.dispose());
  return { ledger_file, signal, provider, journal, worker, call, other };
}
const count = (log: readonly BudgetEvent[], type: BudgetEvent["type"]) => log.filter((e) => e.type === type).length;

describe("a process that is killed at each step", () => {
  it.each(GROUPS)("GW-10 GW-9 after the restart nothing is open, and no call is sent again: %j", async (points) => { await Promise.all(points.map(async (at) => {
    const s = await live(at, "kill");
    await s.worker.exited;
    await s.call;
    const sent = s.provider.requests.length;
    expect(sent, at).toBe(BEFORE_SENDING.includes(at) || at === "after ledger.beginSend" ? 0 : 1);
    await s.other.openRun(RICH);
    const log = await s.journal.read("0042");
    expect(disagreements(s.ledger_file, "0042", log), at).toEqual([]);
    // A call that was perhaps sent has a cost. A call that was not sent has none.
    expect(count(log, "budget.settled"), at).toBe(BEFORE_SENDING.includes(at) ? 0 : 1);
    await s.other.openRun(RICH);
    expect(await s.journal.read("0042")).toEqual(log);
    expect(s.provider.requests).toHaveLength(sent);
    await stopProvider(s.provider);
  })); });
});

describe("closeRun in a second process at each step", () => {
  it.each(GROUPS)("RUN-13 GW-10 the log and the ledger agree, and no call follows an end with no cost: %j", async (points) => { await Promise.all(points.map(async (at) => {
    const s = await live(at, "pause");
    while (!existsSync(`${s.signal}.here`)) await new Promise((done) => setTimeout(done, 2));
    // `harness stop` first writes the end state of the run.
    s.journal.endRun("0042");
    await s.other.closeRun("0042");
    writeFileSync(`${s.signal}.go`, "");
    const answer = await s.call;
    const log = await s.journal.read("0042");
    expect(disagreements(s.ledger_file, "0042", log)).toEqual([]);
    const before = BEFORE_SENDING.includes(at);
    expect(s.provider.requests.length, at).toBe(before ? 0 : 1);
    expect(count(log, "budget.settled"), at).toBe(before ? 0 : 1);
    if (before) expect(answer?.status).toBeGreaterThanOrEqual(400);
    await s.other.closeRun("0042");
    expect(await s.journal.read("0042")).toEqual(log);
    await stopProvider(s.provider);
  })); });
});

describe("the network of a second process", () => {
  it("GW-1 the guard finds a different address also there, and the test gets it", async () => {
    const worker = await startWorker({ ledger_file: join(temporaryFolder(), "budget.db"), models: modelsAt("https://sample.invalid"), now: START, credential: PROVIDER_KEY }, new FakeBudgetJournal());
    const { base_url, run_key } = await worker.open(RICH);
    expect((await post(base_url, FORMAT, run_key, bodyFor(FORMAT))).status).toBe(502);
    while (refused.length === 0) await new Promise((done) => setTimeout(done, 2));
    expect(refused.splice(0)).toEqual(["sample.invalid"]);
  });
});

describe("two gateways with one file", () => {
  it("GW-8 a different model blocks the alias also if a second process ended the reservation during the stream", async () => {
    const env = await makeEnv([stream(FORMAT, { model: "sample-model-9" }, { delay_ms: 100 })]);
    const other = new LocalGateway({ models: modelsAt("http://127.0.0.1:1"), redact: emptyRedactionHook, journal: env.journal, now: () => START, notify: () => undefined }, { ledger_file: env.ledger_file, credential: () => PROVIDER_KEY });
    onTestFinished(() => other.dispose());
    const call = env.call(FORMAT);
    while (env.provider.requests.length === 0) await new Promise((done) => setTimeout(done, 2));
    await other.closeRun("0042");
    expect(env.notices).toEqual([]);
    expect(await call).toMatchObject({ broken: true, text: "" });
    expect(env.notices).toEqual([{ type: "model-blocked", run_id: "0042", model_alias: "default", cause: "different-model" }]);
    expect(count(await env.events(), "budget.settled")).toBe(1);
    const { run_key } = await env.gateway.openRun(RICH);
    expect((await post(env.base_url, FORMAT, run_key, bodyFor(FORMAT))).status).toBe(403);
    expect(env.provider.requests).toHaveLength(1);
  });

  it("GW-10 if closeRun stops between the ledger and the log, the live gateway sends nothing and writes the end", async () => {
    const ledger_file = join(temporaryFolder(), "budget.db");
    const journal = new FakeBudgetJournal();
    const config = { models: SAMPLE_MODELS, redact: emptyRedactionHook, now: () => START, notify: () => undefined };
    const options = { ledger_file, credential: () => PROVIDER_KEY };
    const live = new LocalGateway({ ...config, journal }, options);
    const stopped = new LocalGateway({ ...config, journal: { read: () => Promise.reject(new Error("the process stopped")), append: () => Promise.resolve("refused") } }, options);
    await live.openRun(RICH);
    const r = await live.reserve({ run_id: "0042", call_id: "c", model_alias: "default", max_input_tokens: 1000, max_output_tokens: 100 });
    await expect(stopped.closeRun("0042")).rejects.toThrow("stopped");
    expect(r.ok && (await live.beginSend(r.event.reservation_id))).toBe(false);
    expect((await journal.read("0042")).map((e) => e.type)).toEqual(["budget.reserved", "budget.released"]);
    await live.dispose();
    await stopped.dispose();
  });

  it("GW-10 openRun of one run does not change the open call of a different run", async () => {
    const ledger_file = join(temporaryFolder(), "budget.db");
    const journal = new FakeBudgetJournal();
    const make = () => new LocalGateway({ models: SAMPLE_MODELS, redact: emptyRedactionHook, journal, now: () => START, notify: () => undefined }, { ledger_file, credential: () => PROVIDER_KEY });
    const [a, b] = [make(), make()];
    await a.openRun(makeAccess(5, 9, "a"));
    const r = await a.reserve({ run_id: "a", call_id: "c", model_alias: "default", max_input_tokens: 1000, max_output_tokens: 100 });
    await b.openRun(makeAccess(5, 9, "b"));
    expect(r.ok && (await a.beginSend(r.event.reservation_id))).toBe(true);
    await a.dispose();
    await b.dispose();
  });
});
