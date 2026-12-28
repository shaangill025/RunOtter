import { type BudgetEvent, type ModelFormat, actualCost } from "@harness/contracts";
import { FakeBudgetJournal, FakeGateway, ScriptedProvider, makeGatewayConfig, samplePrice, streamEvents } from "@harness/contracts/testing";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { InputLimit } from "../src/request/input-limit.ts";
import { handleCall } from "../src/server.ts";
import { UsageReader } from "../src/usage.ts";
import { guardNetwork } from "./tools/guard.ts";
import { ALIAS, FORMATS, PROVIDER_KEY, RICH, SNAPSHOT, USE, bodyFor, modelsAt, post, reply, stream } from "./tools/setup.ts";

guardNetwork();

const bytesFor = (format: ModelFormat, over = {}) => Buffer.from(streamEvents(format, reply(format, over)).join(""));
const readerOf = (format: ModelFormat, ...chunks: Uint8Array[]) => {
  const r = new UsageReader(format);
  for (const c of chunks) r.push(c);
  return r;
};
const EXPECTED = { "anthropic-messages": USE, "openai-responses": { ...USE, reasoning: 0 } } as const;

describe("the reader of a stream", () => {
  it.each(FORMATS)("GW-9 gives a use only after the last byte, for each size of the pieces (%s)", (format) => {
    const all = bytesFor(format, { parts: [{ type: "text", text: "é👍" }] });
    for (let n = 0; n < all.length; n++) expect(readerOf(format, all.subarray(0, n)).use()).toBeUndefined();
    for (let n = 1; n < all.length; n++) expect(readerOf(format, all.subarray(0, n), all.subarray(n)).use()).toEqual(EXPECTED[format]);
    expect(readerOf(format, ...Array.from(all, (b) => Uint8Array.of(b))).use()).toEqual(EXPECTED[format]);
    expect(readerOf(format, Buffer.from(all.toString("utf8").replaceAll("\n", "\r\n"))).use()).toEqual(EXPECTED[format]);
  });

  const event = (data: unknown) => Buffer.from(`data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
  it("GW-9 a use that is not possible, a start count with no final count, and data that is not JSON give no use", () => {
    const start = { type: "message_start", message: { model: "m", usage: { input_tokens: 5, output_tokens: 1 } } };
    const stop = { type: "message_stop" };
    const delta = (usage: object) => ({ type: "message_delta", usage });
    const read = (...events: unknown[]) => readerOf("anthropic-messages", ...events.map(event));
    expect(read(start, delta({ output_tokens: 9 }), stop).use()).toMatchObject({ fresh: 5, output: 9 });
    expect(read(start, stop).use()).toBeUndefined();
    expect(read(start, delta({ output_tokens: -1 }), stop).use()).toBeUndefined();
    expect(read(start, delta({ output_tokens: 1.5 }), stop).use()).toBeUndefined();
    expect(read(start, delta({ output_tokens: 1, cache_read_input_tokens: "7" }), stop).use()).toBeUndefined();
    expect(read(start, "{", delta({ output_tokens: 1 }), stop).state).toBe("unreadable");
    expect(readerOf("openai-responses", event({ type: "response.completed", response: { model: "m", usage: { input_tokens: 5, output_tokens: 1, input_tokens_details: { cached_tokens: 6 } } } })).use()).toBeUndefined();
  });

  it("GW-8 reports a different model, also if a later event has the correct name", () => {
    const named = (model: string, type = "response.created") => event({ type, response: { model } });
    expect(readerOf("openai-responses", named("x"), named("m", "response.completed")).model("m")).toBe("x");
    expect(readerOf("openai-responses", named("m")).model("m")).toBe("m");
    expect(readerOf("openai-responses").model("m")).toBeUndefined();
  });
});

describe("a provider that stops after each byte", () => {
  // The real server and the real network code. The ledger is the one of the contracts, because the disk would take minutes.
  async function stopAt(format: ModelFormat, from: number, to: number): Promise<{ events: readonly BudgetEvent[]; complete: number }> {
    const provider = new ScriptedProvider(Array.from({ length: to - from }, (_, i) => stream(format, {}, { stop_at_byte: from + i })));
    const { base_url } = await provider.start();
    const journal = new FakeBudgetJournal();
    const config = { ...makeGatewayConfig(journal), models: modelsAt(base_url) };
    const ledger = new FakeGateway(config);
    await ledger.openRun(RICH);
    const run = { run_id: "0042", server_tools: [], input: new InputLimit() };
    const server = createServer((request, response) => {
      const stop = new AbortController();
      void handleCall({
        config, ledger, runOfKey: () => run, credential: () => PROVIDER_KEY, note: () => undefined, idle_ms: 10_000, blockModel: () => { throw new Error("the model is correct"); },
        recordCall: async (id, payload) => { await journal.append(id, { type: "model.call", payload }, payload.call_id); },
      }, request, response, stop.signal);
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let next = from;
    let complete = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (next++ < to) if (!(await post(at, format, "sample", bodyFor(format))).broken) complete++;
    }));
    server.closeAllConnections();
    server.close();
    await provider.stop();
    return { events: await journal.read("0042"), complete };
  }

  it.each(FORMATS)("GW-9 each stop before the end settles the full reservation, not certain (%s)", async (format) => {
    const size = bytesFor(format).length;
    const PART = 150;
    for (let from = 0; from < size; from += PART) {
      const to = Math.min(from + PART, size);
      const { events, complete } = await stopAt(format, from, to);
      expect(complete).toBe(0);
      const settled = events.flatMap((e) => (e.type === "budget.settled" ? [e.payload] : []));
      expect(settled).toHaveLength(to - from);
      expect(settled.every((s) => !s.certain && s.released_microusd === "0")).toBe(true);
      const calls = events.flatMap((e) => (e.type === "model.call" ? [e.payload] : []));
      expect(calls).toHaveLength(to - from);
      expect(calls.every((c) => c.result === "interrupted" && c.usage === undefined)).toBe(true);
    }
    const { events, complete } = await stopAt(format, size, size + 1);
    expect(complete).toBe(1);
    expect(events.find((e) => e.type === "budget.settled")?.payload).toMatchObject({ certain: true, amount_microusd: actualCost(samplePrice(ALIAS[format]), EXPECTED[format]).toString() });
    expect(SNAPSHOT[format]).toBe(reply(format).model);
  });
});
