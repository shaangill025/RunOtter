import { readFileSync, readdirSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { type AddressInfo, Server } from "node:net";
import { dirname, join } from "node:path";
import { type BudgetEvent, type ModelFormat, actualCost, maximumCost, microUsd, modelPrice } from "@harness/contracts";
import { FakeBudgetJournal, SAMPLE_MODELS, makeAccess, makeGatewayConfig, samplePrice, streamEvents } from "@harness/contracts/testing";
import { describe, expect, it } from "vitest";
import { LocalGateway } from "../src/index.ts";
import { doNotWaitForDisk } from "./tools/disk.ts";
import { guardNetwork, refused } from "./tools/guard.ts";
import { FORBIDDEN } from "./tools/requests.ts";
import {
  ALIAS, type Env, FORMATS, PROVIDER_KEY, RICH, SNAPSHOT, USE, bodyFor, contextHeader, disagreements, makeEnv, modelsAt, post, reply, stream,
} from "./tools/setup.ts";

doNotWaitForDisk();
guardNetwork();

const types = (events: readonly BudgetEvent[]) => events.map((e) => e.type);
const settled = (events: readonly BudgetEvent[]) => events.flatMap((e) => (e.type === "budget.settled" ? [e.payload] : []));
const calls = (events: readonly BudgetEvent[]) => events.flatMap((e) => (e.type === "model.call" ? [e.payload] : []));
const status = (format: ModelFormat, n: number, message = "sample") => ({ format, answer: { type: "status" as const, status: n, message } });
const FULL = ["budget.reserved", "budget.settled", "model.call"];
const RELEASED = ["budget.reserved", "budget.released", "model.call"];

async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await condition())) await new Promise((done) => setTimeout(done, 2));
}

/** Nothing went to the provider, and no money is used. */
async function expectNothingSent(env: Env): Promise<void> {
  expect(env.provider.requests).toHaveLength(0);
  expect(await env.events()).toEqual([]);
}

describe("one model call", () => {
  it.each(FORMATS)("GW-1 GW-9 gives the exact stream to the engine and settles the reported use (%s)", async (format) => {
    const env = await makeEnv([stream(format)]);
    const answer = await env.call(format, undefined, contextHeader("123"));
    expect([answer.status, answer.broken, answer.headers.get("content-type")]).toEqual([200, false, "text/event-stream"]);
    expect(answer.text).toContain(format === "anthropic-messages" ? "event: message_stop" : "event: response.completed");
    const events = await env.events();
    expect(types(events)).toEqual(FULL);
    const cost = actualCost(samplePrice(ALIAS[format]), USE);
    expect(settled(events)[0]).toMatchObject({ amount_microusd: cost.toString(), certain: true });
    expect(disagreements(env.ledger_file, "0042", events)).toEqual([]);
  });

  it("CTX-5 GW-11 model.call has the use, the limits, the version of the prices, and the size of the context", async () => {
    const env = await makeEnv([stream("openai-responses")]);
    await env.call("openai-responses", undefined, contextHeader("123"));
    const [call] = calls(await env.events());
    expect(call).toMatchObject({
      model_alias: "other", model_snapshot: "sample-model-2", result: "completed", usage: { ...USE, reasoning: 0 }, price_list_version: "sample-1", max_output_tokens: 100, supplied_context_tokens: 123,
    });
    expect(call?.max_input_tokens).toBe(env.provider.requests[0]?.body.length);
    // The header is for the gateway only.
    expect(JSON.stringify(env.provider.requests[0]?.headers)).not.toContain("harness");
  });

  it.each(FORMATS)("GW-2 GW-8 the provider gets the snapshot and its own key, and not the run key (%s)", async (format) => {
    const env = await makeEnv([stream(format)]);
    await env.call(format);
    const [r] = env.provider.requests;
    expect(JSON.parse(Buffer.from(r?.body ?? []).toString("utf8"))).toMatchObject({ model: SNAPSHOT[format] });
    expect(format === "anthropic-messages" ? r?.headers["x-api-key"] : r?.headers["authorization"]).toBe(format === "anthropic-messages" ? PROVIDER_KEY : `Bearer ${PROVIDER_KEY}`);
    expect(JSON.stringify(r?.headers)).not.toContain(env.run_key);
  });

  it.each(FORMATS)("GW-9 reads events in small packets, in one packet, and two times (%s)", async (format) => {
    const env = await makeEnv([stream(format, {}, { packet_bytes: 7 }), stream(format, {}, { repeat_event: 0 }), stream(format, { cut: true }), stream(format, { parts: [{ type: "tool", name: "read", input: { path: "a" } }] })]);
    for (let i = 0; i < 4; i++) expect((await env.call(format)).broken).toBe(false);
    const events = settled(await env.events());
    expect(events.map((e) => [e.certain, e.amount_microusd])).toEqual(Array(4).fill([true, actualCost(samplePrice(ALIAS[format]), USE).toString()]));
  });

  it("GW-3 the ledger has the real cost before the engine gets the end of the answer", async () => {
    const first = maximumCost(samplePrice(), 400, 100);
    const env = await makeEnv(Array.from({ length: 5 }, () => stream("anthropic-messages")), { access: { ...RICH, run_limit: first } });
    for (let i = 0; i < 5; i++) expect((await env.call("anthropic-messages")).status).toBe(200);
  });
});

describe("the table of outcomes", () => {
  it.each(FORMATS.flatMap((f) => [400, 401, 403, 404, 429].map((n) => [n, f] as const)))("GW-9 the status %i before work gives a release (%s)", async (n, format) => {
    const env = await makeEnv([status(format, n)]);
    expect((await env.call(format)).status).toBe(n);
    const events = await env.events();
    expect(types(events)).toEqual(RELEASED);
    expect(calls(events)[0]?.result).toBe("failed");
  });

  it.each(FORMATS.flatMap((f) => [408, 500, 503, 529, 302].map((n) => [n, f] as const)))("GW-9 the status %i gives a full settlement that is not certain (%s)", async (n, format) => {
    const env = await makeEnv([status(format, n)]);
    expect((await env.call(format)).status).toBe(n === 302 ? 502 : n);
    const events = await env.events();
    expect(types(events)).toEqual(FULL);
    expect(settled(events)[0]).toMatchObject({ certain: false, released_microusd: "0" });
    expect(calls(events)[0]?.usage).toBeUndefined();
  });

  it("GW-9 a connection that never opened gives a release, and a lost connection gives a full settlement", async () => {
    const env = await makeEnv([{ format: "openai-responses", answer: { type: "disconnect" } }], {
      models: (at) => { const m = modelsAt(at); return { ...m, aliases: { ...m.aliases, default: { ...m.aliases["default"], base_url: "http://127.0.0.1:1" } } } as typeof m; },
    });
    expect((await env.call("anthropic-messages")).status).toBe(502);
    expect((await env.call("openai-responses")).status).toBe(502);
    expect(types(await env.events())).toEqual([...RELEASED, ...FULL]);
  });

  it.each(FORMATS)("GW-9 an error event after the status 200, and an answer with no use, give a full settlement (%s)", async (format) => {
    const env = await makeEnv([stream(format, { error: "overloaded" }), stream(format, { use: undefined })]);
    expect((await env.call(format)).text).toContain("overloaded");
    expect((await env.call(format)).broken).toBe(false);
    const events = await env.events();
    expect(settled(events).map((s) => s.certain)).toEqual([false, false]);
    expect(calls(events).map((c) => [c.result, c.usage])).toEqual([["failed", undefined], ["completed", undefined]]);
  });

  it.each(FORMATS)("GW-8 a different model gives the highest price, blocks the alias, and the engine gets no complete answer (%s)", async (format) => {
    const env = await makeEnv([stream(format, { model: "sample-model-9" })]);
    const answer = await env.call(format);
    expect([answer.broken, answer.text]).toEqual([true, ""]);
    const highest = Object.values(SAMPLE_MODELS.aliases).map((a) => actualCost(modelPrice(a), USE)).reduce((a, b) => (a > b ? a : b));
    expect(settled(await env.events())[0]).toMatchObject({ certain: true, amount_microusd: highest.toString() });
    expect(env.notices).toEqual([{ type: "model-blocked", run_id: "0042", model_alias: ALIAS[format], cause: "different-model" }]);
    expect((await env.call(format)).status).toBe(403);
    expect(env.provider.requests).toHaveLength(1);
  });

  const other = { model: "sample-model-9" };
  const firstEvent = (format: ModelFormat) => Buffer.byteLength(streamEvents(format, reply(format, other))[0] ?? "");
  /** The money is not certain, and the block is. */
  async function expectBlocked(env: Env, format: ModelFormat): Promise<void> {
    expect(settled(await env.events())).toMatchObject([{ certain: false, released_microusd: "0" }]);
    expect(env.notices).toEqual([{ type: "model-blocked", run_id: "0042", model_alias: ALIAS[format], cause: "different-model" }]);
    expect((await env.call(format)).status).toBe(403);
    expect(env.provider.requests).toHaveLength(1);
    expect(env.notices).toHaveLength(1);
  }

  it.each(FORMATS.flatMap((f) => (["no use", "an error event", "a cut stream", "a cut after the first event"] as const).map((n) => [n, f] as const)))("GW-8 a different model blocks the alias also with %s (%s)", async (name, format) => {
    const env = await makeEnv([{
      "no use": stream(format, { ...other, use: undefined }), "an error event": stream(format, { ...other, error: "overloaded" }),
      "a cut stream": stream(format, other, { stop_at_byte: firstEvent(format) + 40 }), "a cut after the first event": stream(format, other, { stop_at_byte: firstEvent(format) }),
    }[name]]);
    const answer = await env.call(format);
    expect([answer.broken, answer.text]).toEqual([true, ""]);
    await expectBlocked(env, format);
  });

  it.each(FORMATS)("GW-8 a different model blocks the alias also if the client stops during the stream (%s)", async (format) => {
    const env = await makeEnv([stream(format, other, { packet_bytes: firstEvent(format), delay_ms: 50 })]);
    const stop = new AbortController();
    const call = post(env.base_url, format, env.run_key, bodyFor(format), {}, stop.signal).catch(() => undefined);
    await until(() => env.notices.length === 1);
    stop.abort();
    await call;
    await until(async () => (await env.events()).length === 3);
    await expectBlocked(env, format);
  });

  it.each(FORMATS)("GW-8 the engine gets nothing before the provider reports the correct model, and nothing if it reports none (%s)", async (format) => {
    const env = await makeEnv([stream(format, other, { packet_bytes: 60, delay_ms: 15 })]);
    const first = await env.call(format);
    expect([first.broken, first.text]).toEqual([true, ""]);
    const second = await makeEnv([stream(format, { model: "" })]);
    const none = await second.call(format);
    expect([none.broken, none.text]).toEqual([true, ""]);
    expect(settled(await second.events())).toMatchObject([{ certain: false }]);
    expect(second.notices).toEqual([]);
  });

  it("GW-8 a later run and a new process learn why the alias is blocked, one time", async () => {
    const env = await makeEnv([stream("anthropic-messages", other)]);
    await env.call("anthropic-messages");
    const call = { call_id: "c", model_alias: "default", max_input_tokens: 10, max_output_tokens: 10 };
    const notice = { type: "model-blocked", model_alias: "default", cause: "different-model" };
    const notices: unknown[] = [];
    const next = new LocalGateway({ ...makeGatewayConfig(env.journal), models: env.models, notify: (n) => { notices.push(n); } }, { ledger_file: env.ledger_file, credential: () => PROVIDER_KEY });
    for (const [gateway, run_id] of [[env.gateway, "b"], [next, "c"]] as const) {
      await gateway.openRun({ ...RICH, run_id });
      for (let i = 0; i < 2; i++) expect(await gateway.reserve({ ...call, run_id })).toEqual({ ok: false, reason: "model-blocked" });
    }
    expect(env.notices.slice(1)).toEqual([{ ...notice, run_id: "b" }]);
    expect(notices).toEqual([{ ...notice, run_id: "c" }]);
    await next.dispose();
  });

  it("GW-9 a cost above the reservation is in the log in full, and blocks the alias until its configuration changes", async () => {
    const env = await makeEnv([stream("anthropic-messages", { use: { ...USE, output: 100_000 } })]);
    expect((await env.call("anthropic-messages")).broken).toBe(false);
    const [s] = settled(await env.events());
    expect(s).toMatchObject({ certain: true, released_microusd: "0", amount_microusd: actualCost(samplePrice(), { ...USE, output: 100_000 }).toString() });
    expect((await env.call("anthropic-messages")).status).toBe(403);
    expect(env.notices[0]).toMatchObject({ cause: "cost-above-reservation" });
  });

  it("GW-9 if the client stops, the request to the provider stops, and the full reservation is settled", async () => {
    const env = await makeEnv([stream("anthropic-messages", {}, { packet_bytes: 50, delay_ms: 20 })]);
    const stop = new AbortController();
    const call = post(env.base_url, "anthropic-messages", env.run_key, bodyFor("anthropic-messages"), {}, stop.signal).catch(() => undefined);
    await until(() => env.provider.requests.length === 1);
    stop.abort();
    await call;
    await until(async () => (await env.events()).length === 3);
    const events = await env.events();
    expect(settled(events)[0]).toMatchObject({ certain: false, released_microusd: "0" });
    expect(calls(events)[0]?.result).toBe("interrupted");
  });

  it("GW-9 a provider that sends nothing for too long gives a full settlement", async () => {
    const env = await makeEnv([stream("openai-responses", {}, { delay_ms: 1000 })], { options: { idle_ms: 60 } });
    expect((await env.call("openai-responses")).broken).toBe(true);
    expect(settled(await env.events())[0]?.certain).toBe(false);
  });

  it("GW-1 a stop of the server ends a call, also one with an incomplete request, and leaves nothing open", async () => {
    const env = await makeEnv([stream("anthropic-messages", {}, { packet_bytes: 50, delay_ms: 20 })]);
    const call = env.call("anthropic-messages").catch(() => undefined);
    const half = httpRequest(`${env.base_url}/v1/messages`, { method: "POST", headers: { "x-api-key": env.run_key, "content-length": 1000 } });
    half.on("error", () => undefined).write("{");
    await until(() => env.provider.requests.length === 1);
    await env.gateway.stop();
    await call;
    expect(await env.gateway.openReservations("0042")).toEqual([]);
    expect(types(await env.events())).toEqual(FULL);
  });

  it("GW-9 a later reconciliation of an interrupted stream gives the exact difference", async () => {
    for (const format of FORMATS) {
      const env = await makeEnv([stream(format, {}, { stop_at_byte: 300 })]);
      expect((await env.call(format)).broken).toBe(true);
      const [s] = settled(await env.events());
      if (s === undefined) throw new Error("no settlement");
      expect(s.certain).toBe(false);
      const c = await env.gateway.reconcile(s.reservation_id, "evt-1", USE);
      expect(c.ok && BigInt(s.amount_microusd) + BigInt(c.event.difference_microusd)).toBe(actualCost(samplePrice(ALIAS[format]), USE));
    }
  });
});

describe("a refused call", () => {
  it("GW-5 GW-8 GW-11 for each forbidden field, the provider receives nothing and no money is reserved", async () => {
    const env = await makeEnv([]);
    for (const [name, format, over] of FORBIDDEN) {
      const answer = await env.call(format, bodyFor(format, over));
      expect([name, answer.status >= 400 && answer.status < 500, answer.headers.get("x-should-retry")]).toEqual([name, true, "false"]);
    }
    for (const body of ["{", "[]", "null", "1"]) expect((await env.call("anthropic-messages", body)).status).toBe(400);
    for (const headers of [{ "anthropic-beta": "sample" }, { "openai-beta": "sample" }, { "anthropic-version": "2020-01-01" }, { "content-encoding": "gzip" }, contextHeader("-1")])
      expect((await env.call("anthropic-messages", undefined, headers)).status).toBe(400);
    await expectNothingSent(env);
  });

  it("GW-3 a call above a limit gets 429 with x-should-retry false, and the run control learns the limit", async () => {
    for (const [access, limit] of [[{ ...RICH, run_limit: microUsd(1n) }, "cost"], [{ ...RICH, daily_limit: microUsd(1n) }, "daily_cost"]] as const) {
      const env = await makeEnv([], { access });
      for (const format of FORMATS) {
        const answer = await env.call(format);
        expect([answer.status, answer.headers.get("x-should-retry")]).toEqual([429, "false"]);
      }
      expect(env.notices).toEqual([{ type: "limit", run_id: "0042", limit }, { type: "limit", run_id: "0042", limit }]);
      await expectNothingSent(env);
    }
  });

  it("GW-9 the engine decides about a second call after a refusal of the provider, and it has its own reservation", async () => {
    const env = await makeEnv([status("anthropic-messages", 429), stream("anthropic-messages")]);
    expect((await env.call("anthropic-messages")).headers.get("x-should-retry")).toBeNull();
    expect((await env.call("anthropic-messages")).status).toBe(200);
    expect(types(await env.events())).toEqual([...RELEASED, ...FULL]);
  });

  it("GW-6 POL-17 a revocation of a model or a key applies to the next call, and an alias that the snapshot does not name is refused", async () => {
    const env = await makeEnv([stream("anthropic-messages")], { access: { ...RICH, models: ["default"] } });
    expect((await env.call("openai-responses")).status).toBe(403);
    expect((await env.call("anthropic-messages")).status).toBe(200);
    await env.gateway.revoke("0042", { revocation_id: "r", effect: { type: "remove-key", key_id: "sample-provider" } });
    expect((await env.call("anthropic-messages")).status).toBe(403);
  });

  it("POL-17 a revocation that comes while openRun operates applies to the first call", async () => {
    const journal = new FakeBudgetJournal();
    const hook: { during?: () => Promise<void> } = {};
    const read = async (id: string) => { await hook.during?.(); return journal.read(id); };
    const env = await makeEnv([stream("anthropic-messages")], { config: { journal: { read, append: (...a) => journal.append(...a) } } });
    await env.call("anthropic-messages");
    let count = 0;
    hook.during = () => { count++; return env.gateway.revoke("0042", { revocation_id: "r", effect: { type: "remove-model", model: "default" } }); };
    const { run_key } = await env.gateway.openRun(RICH);
    expect(count).toBe(1);
    expect((await post(env.base_url, "anthropic-messages", run_key, bodyFor("anthropic-messages"))).status).toBe(403);
    expect(env.provider.requests).toHaveLength(1);
  });

  it("GW-1 only POST on the two paths, and only on the local address", async () => {
    const env = await makeEnv([]);
    expect((await fetch(`${env.base_url}/v1/messages`)).status).toBe(404);
    expect((await fetch(`${env.base_url}/v1/models`, { method: "POST" })).status).toBe(404);
    expect(new URL(env.base_url).hostname).toBe("127.0.0.1");
  });
});

describe("the run key", () => {
  it("GW-2 a false, closed, replaced, or old key, and the key of the other header, are refused", async () => {
    const env = await makeEnv([], { options: { key_life_ms: 1000 } });
    const status_ = async (key: string) => (await post(env.base_url, "anthropic-messages", key, bodyFor("anthropic-messages"))).status;
    expect(await status_("run-false")).toBe(401);
    expect((await fetch(`${env.base_url}/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${env.run_key}` } })).status).toBe(401);
    const { run_key: second } = await env.gateway.openRun(RICH);
    expect(await status_(env.run_key)).toBe(401);
    env.clock.now += 1000;
    expect(await status_(second)).toBe(401);
    const { run_key: third } = await env.gateway.openRun(RICH);
    await env.gateway.closeRun("0042");
    expect(await status_(third)).toBe(401);
    await expectNothingSent(env);
  });

  it("GW-2 the files of the ledger contain only the hash of the run key, and no provider key", async () => {
    const env = await makeEnv([stream("anthropic-messages")]);
    await env.call("anthropic-messages");
    const folder = dirname(env.ledger_file);
    const bytes = readdirSync(folder).map((f) => readFileSync(join(folder, f)).toString("latin1")).join("");
    expect(bytes).toContain("res-");
    expect(bytes).not.toContain(env.run_key);
    expect(bytes).not.toContain(PROVIDER_KEY);
  });

  it("GW-2 no answer, log, notice, or note contains a provider key, also if the provider sends it back", async () => {
    const env = await makeEnv([status("anthropic-messages", 400, `bad ${PROVIDER_KEY}`), status("anthropic-messages", 401, `key ${PROVIDER_KEY.slice(0, 12)}...`), status("openai-responses", 500, PROVIDER_KEY)]);
    const answers = [await env.call("anthropic-messages"), await env.call("anthropic-messages"), await env.call("openai-responses")];
    expect(answers[0]?.text).toContain("bad [provider key]");
    const all = JSON.stringify([answers.map((a) => [a.text, [...a.headers]]), await env.events(), env.notices, env.notes]);
    expect(all).not.toContain(PROVIDER_KEY.slice(0, 12));
  });

  it("GW-2 a missing provider key refuses the call before a reservation, and the engine does not see the cause", async () => {
    const env = await makeEnv([], { options: { credential: () => { throw new Error("/private/place"); } } });
    const answer = await env.call("anthropic-messages");
    expect(answer.status).toBe(503);
    expect(answer.text).not.toContain("/private/place");
    await expectNothingSent(env);
  });
});

describe("the redaction hook", () => {
  it("GW-7 the provider gets the changed request, and the reservation is for the changed request", async () => {
    const env = await makeEnv([stream("anthropic-messages")], {
      config: { redact: (r) => ({ ...r, body: { ...(r.body as object), messages: [{ role: "user", content: "x".repeat(5000) }] } }) },
    });
    await env.call("anthropic-messages");
    const body = Buffer.from(env.provider.requests[0]?.body ?? []).toString("utf8");
    expect(body).not.toContain("hello");
    expect(calls(await env.events())[0]?.max_input_tokens).toBe(body.length);
  });
  it("GW-7 a hook that fails or adds a forbidden field sends nothing", async () => {
    for (const redact of [() => { throw new Error("sample"); }, (r: { body: unknown }) => ({ ...r, body: { ...(r.body as object), speed: "fast" } })]) {
      const env = await makeEnv([], { config: { redact: redact as never } });
      expect((await env.call("anthropic-messages")).status).toBeGreaterThanOrEqual(400);
      await expectNothingSent(env);
    }
  });
});

describe("the log", () => {
  it("GW-10 if the log refuses or loses the reservation, nothing is sent", async () => {
    for (const result of ["refused", "error"] as const) {
      const env = await makeEnv([], { config: { journal: { read: () => Promise.resolve([]), append: () => (result === "refused" ? Promise.resolve(result) : Promise.reject(new Error("disk"))) } } });
      expect((await env.call("anthropic-messages")).status).toBe(409);
      expect(await env.gateway.openReservations("0042")).toEqual([]);
      await expectNothingSent(env);
    }
  });
});

describe("a log with an error", () => {
  /** The log fails one time for this event, before or after it stored it. */
  const failing = (type: BudgetEvent["type"], when: "before" | "after") => {
    const journal = new FakeBudgetJournal();
    let failed = false;
    const append: FakeBudgetJournal["append"] = async (id, event, key) => {
      const now = !failed && event.type === type;
      if (now) failed = true;
      if (now && when === "before") throw new Error("disk");
      const result = await journal.append(id, event, key);
      if (now) throw new Error("disk");
      return result;
    };
    return { journal, port: { read: (id: string) => journal.read(id), append } };
  };

  it("GW-10 if nobody knows that the log has the reservation, nothing is sent, and the log gets its end", async () => {
    const { journal, port } = failing("budget.reserved", "after");
    const env = await makeEnv([], { config: { journal: port } });
    expect((await env.call("anthropic-messages")).status).toBe(409);
    expect(types(await journal.read("0042"))).toEqual(["budget.reserved", "budget.released"]);
    expect(disagreements(env.ledger_file, "0042", await journal.read("0042"))).toEqual([]);
  });

  it("GW-10 if the log loses the end, the engine gets no complete answer, and closeRun writes the end of the ledger", async () => {
    for (const when of ["before", "after"] as const) {
      const { journal, port } = failing("budget.settled", when);
      const env = await makeEnv([stream("anthropic-messages")], { config: { journal: port } });
      expect((await env.call("anthropic-messages")).broken).toBe(true);
      await env.gateway.closeRun("0042");
      const log = await journal.read("0042");
      expect(types(log)).toEqual(["budget.reserved", "budget.settled"]);
      expect(settled(log)[0]).toMatchObject({ certain: true });
      expect(disagreements(env.ledger_file, "0042", log)).toEqual([]);
    }
  });
});

describe("the network", () => {
  it("GW-1 the guard of the tests finds a different address, and the call has no cost", async () => {
    for (const base_url of ["https://sample.invalid", "http://localhost:1"]) {
      const env = await makeEnv([], { models: () => modelsAt(base_url) });
      expect((await env.call("anthropic-messages")).status).toBe(502);
      expect(refused.splice(0)).toEqual([new URL(base_url).hostname]);
      expect(types(await env.events())).toEqual(RELEASED);
    }
  });

  it("GW-1 each test file of the gateway has the guard", () => {
    const folder = new URL(".", import.meta.url).pathname;
    const files = readdirSync(folder).filter((f) => f.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(5);
    expect(files.filter((f) => !/^guardNetwork\(\);$/m.test(readFileSync(join(folder, f), "utf8")))).toEqual([]);
  });

  it("GW-1 the server listens only on 127.0.0.1, so a different computer cannot reach it", async () => {
    const servers: Server[] = [];
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (this: Server, ...args: never[]) { servers.push(this); return Reflect.apply(listen, this, args) as Server; } as typeof listen;
    try {
      const env = await makeEnv([]);
      const own = servers.map((s) => s.address() as AddressInfo).find((a) => a.port === Number(new URL(env.base_url).port));
      expect(own?.address).toBe("127.0.0.1");
    } finally {
      Server.prototype.listen = listen;
    }
  });

  it("GW-1 only one file of the gateway opens a connection", () => {
    const root = new URL("../src", import.meta.url).pathname;
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    const open = files.filter((f) => /\bfetch\(|node:(?:https|net|tls|dgram|dns|http2)"|request as httpRequest|WebSocket/.test(readFileSync(join(root, f), "utf8")));
    // `gateway.ts` has only the type of a local address.
    expect(open.sort()).toEqual(["gateway.ts", "provider.ts"]);
    expect(readFileSync(join(root, "gateway.ts"), "utf8")).toMatch(/import type \{ AddressInfo \} from "node:net"/);
  });
});

describe("parallel calls in one process", () => {
  it("GW-3 100 calls start together with money for 10: 10 are sent", async () => {
    // All calls wait here for the last one, so no answer can end and give its money back before each call asked for it.
    let arrived = 0;
    let go = (): void => undefined;
    const all = new Promise<void>((done) => { go = done; });
    const env = await makeEnv(Array.from({ length: 10 }, () => stream("anthropic-messages", {}, { packet_bytes: 200, delay_ms: 60 })), {
      access: makeAccess(9, 9), config: { redact: async (r) => { if (++arrived === 100) go(); await all; return r; } },
    });
    const size = Buffer.byteLength(JSON.stringify({ ...bodyFor("anthropic-messages"), service_tier: "standard_only", inference_geo: "sample", model: SNAPSHOT["anthropic-messages"] }));
    const cost = maximumCost(samplePrice(), size, 100);
    const { run_key } = await env.gateway.openRun({ ...RICH, run_limit: microUsd(cost * 11n - 1n) });
    const answers = await Promise.all(Array.from({ length: 100 }, () => post(env.base_url, "anthropic-messages", run_key, bodyFor("anthropic-messages"))));
    expect(answers.filter((a) => a.status === 200)).toHaveLength(10);
    expect(answers.filter((a) => a.status === 429)).toHaveLength(90);
    expect(env.provider.requests).toHaveLength(10);
  });
});
