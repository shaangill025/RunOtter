import type { ModelFormat } from "@harness/contracts";
import { type ModelReply, streamEvents } from "@harness/contracts/testing";
import { describe, expect, it } from "vitest";
import { FORMATS as ADAPTERS, bodyOf } from "../src/client.ts";
import { readAnswer } from "../src/formats/data.ts";
import type { Answer, Conversation, Message } from "../src/messages.ts";
import { FORMATS, USE, say, tool, write } from "./setup.ts";

const PARTS = [say("I write “two” files."), write("a.ts", "é"), tool("bash", { command: "ls" })];
const replyOf = (over: Partial<ModelReply> = {}): ModelReply => ({ model: "m", parts: PARTS, use: USE, ...over });
async function* inPackets(bytes: Uint8Array, size = bytes.length || 1) {
  await Promise.resolve();
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}
const read = (format: ModelFormat, events: readonly string[], size?: number): Promise<Answer> => readAnswer(inPackets(Buffer.from(events.join("")), size), ADAPTERS[format].reader());
/** The events of a format as data, so that a test can change them. */
const dataOf = (events: readonly string[]) => events.map((e) => JSON.parse(e.slice(e.indexOf("data: ") + 6)) as Record<string, unknown>);
const lines = (all: readonly object[]) => all.map((d) => `data: ${JSON.stringify(d)}\n\n`);
/** The two formats have different IDs. */
const neutral = (a: Answer) => ({ ...a, blocks: a.blocks.map((b) => (b.type === "call" ? { ...b, id: "id" } : b)) });

const conversation = (messages: readonly Message[], cache_duration: Conversation["cache_duration"] = "none"): Conversation =>
  ({ model: "default", max_output_tokens: 100, cache_duration, system: "rules", tools: [{ name: "read", description: "Reads.", schema: { type: "object" } }], messages });
const HISTORY: Message[] = [
  { role: "user", text: "task" },
  { role: "assistant", blocks: [{ type: "text", text: "I read." }, { type: "call", id: "1", name: "read", input: { path: "a" } }, { type: "call", id: "2", name: "read", invalid: "{\"pa" }] },
  { role: "tools", results: [{ id: "1", ok: true, text: "A" }, { id: "2", ok: false, text: "no" }] },
];

describe("GW-4 the two formats give the same neutral answer", () => {
  it("GW-4 text, two calls, the use, and the model are the same", async () => {
    const all = await Promise.all(FORMATS.map(async (f) => neutral(await read(f, streamEvents(f, replyOf())))));
    expect(all[0]).toEqual({
      end: "tools", model: "m", usage: { input_tokens: 15, output_tokens: 4 },
      blocks: [{ type: "text", text: "I write “two” files." }, { type: "call", id: "id", name: "write", input: { path: "a.ts", content: "é" } }, { type: "call", id: "id", name: "bash", input: { command: "ls" } }],
    });
    expect(all[1]).toEqual(all[0]);
  });
  it("GW-4 an answer with only text, a cut answer, and an answer with no use are the same", async () => {
    for (const over of [{ parts: [say("yes")] }, { cut: true }, { use: undefined }]) {
      const [a, b] = await Promise.all(FORMATS.map(async (f) => neutral(await read(f, streamEvents(f, replyOf(over))))));
      expect(a).toEqual(b);
    }
  });
});

describe.each(FORMATS)("GW-4 %s: the stream", (format) => {
  const events = streamEvents(format, replyOf());

  it("GW-4 packets of each size give the same answer", async () => {
    const full = await read(format, events);
    for (const size of [1, 2, 3, 7, 100]) expect(await read(format, events, size)).toEqual(full);
    expect(await read(format, events.map((e) => e.replaceAll("\n", "\r\n")), 1)).toEqual(full);
  });
  it("GW-4 a stream that stops at each byte before its end event gives no answer", async () => {
    const all = Buffer.from(events.join(""));
    // The last byte is the end of the empty line that completes the event.
    for (let n = 0; n < all.length; n++) await expect(readAnswer(inPackets(all.subarray(0, n)), ADAPTERS[format].reader())).rejects.toThrow("ended before");
  });
  it("GW-4 an event that occurs two times never gives a different call", async () => {
    const full = await read(format, events);
    for (const i of events.keys()) {
      const twice = events.flatMap((e, j) => (i === j ? [e, e] : [e]));
      const answer = await read(format, twice).catch(() => undefined);
      // Only this format has a number for each event.
      if (format === "openai-responses") expect(answer).toEqual(full);
      for (const b of answer?.blocks ?? []) if (b.type === "call" && "input" in b) expect(full.blocks).toContainEqual(b);
    }
  });
  it("GW-4 an error event and data that is not JSON give no answer", async () => {
    await expect(read(format, streamEvents(format, replyOf({ error: "too busy" })))).rejects.toThrow("too busy");
    await expect(read(format, ["data: {\n\n", ...events])).rejects.toThrow("cannot be read");
    await expect(read(format, ["data: 1\n\n", ...events])).rejects.toThrow("not an object");
  });
  it("GW-4 a text of only spaces does not go back, because a provider refuses it", async () => {
    expect((await read(format, streamEvents(format, replyOf({ parts: [say(" \n"), write("a")] })))).blocks.map((b) => b.type)).toEqual(["call"]);
  });
  it("GW-4 two calls with one ID give no answer", async () => {
    const same = events.map((e) => e.replaceAll("toolu_2", "toolu_1").replaceAll("call_2", "call_1"));
    await expect(read(format, same)).rejects.toThrow("the same ID");
  });
  it("GW-4 arguments that are not one object never become a call that operates", async () => {
    for (const input of [[1], "text", 5, null]) {
      const { blocks } = await read(format, streamEvents(format, replyOf({ parts: [tool("read", input)] })));
      expect(blocks).toEqual([{ type: "call", id: expect.any(String) as string, name: "read", invalid: JSON.stringify(input) }]);
    }
  });
});

describe("GW-4 the Anthropic format", () => {
  const f = "anthropic-messages";
  const base = dataOf(streamEvents(f, replyOf()));
  const change = (type: string, over: object) => lines(base.map((d) => (d["type"] === type ? { ...d, ...over } : d)));

  it("GW-4 an end that does not agree with the calls, or that is not known, gives no answer", async () => {
    await expect(read(f, change("message_delta", { delta: { stop_reason: "end_turn" } }))).rejects.toThrow("does not wait");
    for (const stop_reason of ["pause_turn", "toString", null]) await expect(read(f, change("message_delta", { delta: { stop_reason } }))).rejects.toThrow("unknown end");
    const text = dataOf(streamEvents(f, replyOf({ parts: [say("yes")] })));
    await expect(read(f, lines(text.map((d) => (d["type"] === "message_delta" ? { ...d, delta: { stop_reason: "tool_use" } } : d))))).rejects.toThrow("there is no call");
  });
  it("GW-4 a refusal is not a normal end", async () => {
    expect((await read(f, change("message_delta", { delta: { stop_reason: "refusal" } }))).end).toBe("refused");
  });
  it("GW-4 a block with no end or of an unknown type gives no answer", async () => {
    await expect(read(f, lines(base.filter((d) => d["type"] !== "content_block_stop")))).rejects.toThrow("no end");
    await expect(read(f, change("content_block_start", { content_block: { type: "server_tool_use" } }))).rejects.toThrow("unknown type");
    await expect(read(f, change("content_block_delta", { index: 9 }))).rejects.toThrow("not open");
  });
  it("GW-4 reasoning goes back without a change, and a call with no arguments is an empty object", async () => {
    const at = (index: number, content_block: object, ...deltas: object[]) => [
      { type: "content_block_start", index, content_block }, ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })), { type: "content_block_stop", index },
    ];
    const { blocks } = await read(f, lines([
      { type: "message_start", message: { model: "m" } },
      ...at(0, { type: "thinking", thinking: "", signature: "" }, { type: "thinking_delta", thinking: "Hm" }, { type: "signature_delta", signature: "s1" }, { type: "signature_delta", signature: "s2" }),
      ...at(1, { type: "redacted_thinking", data: "closed" }), ...at(2, { type: "text", text: "" }), ...at(3, { type: "tool_use", id: "t", name: "read", input: {} }),
      { type: "message_delta", delta: { stop_reason: "tool_use" } }, { type: "message_stop" },
    ]));
    const { messages } = JSON.parse(bodyOf(f, conversation([{ role: "assistant", blocks }]))) as { messages: unknown };
    expect(messages).toEqual([{ role: "assistant", content: [{ type: "thinking", thinking: "Hm", signature: "s1s2" }, { type: "redacted_thinking", data: "closed" }, { type: "tool_use", id: "t", name: "read", input: {} }] }]);
    // The other provider cannot read it.
    expect(bodyOf("openai-responses", conversation([{ role: "assistant", blocks }]))).not.toContain("s1s2");
  });
  it("GW-4 the request has all results in one message, and a cache time only if the alias has one", () => {
    const { messages, ...rest } = JSON.parse(bodyOf(f, conversation(HISTORY, "5m"))) as Record<string, unknown>;
    expect(messages).toEqual([
      { role: "user", content: [{ type: "text", text: "task" }] },
      { role: "assistant", content: [{ type: "text", text: "I read." }, { type: "tool_use", id: "1", name: "read", input: { path: "a" } }, { type: "tool_use", id: "2", name: "read", input: { INVALID_JSON: "{\"pa" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "A" }, { type: "tool_result", tool_use_id: "2", content: "no", is_error: true }] },
    ]);
    expect(rest).toEqual({
      model: "default", max_tokens: 100, stream: true, system: "rules", cache_control: { type: "ephemeral", ttl: "5m" },
      tools: [{ name: "read", description: "Reads.", input_schema: { type: "object" }, eager_input_streaming: true }],
    });
    for (const none of ["none", "24h"] as const) expect(bodyOf(f, conversation(HISTORY, none))).not.toContain("cache_control");
  });
});

describe("GW-4 the OpenAI format", () => {
  const f = "openai-responses";
  const item = (output_index: number, i: object) => ({ type: "response.output_item.done", output_index, item: i });
  const done = { type: "response.completed", response: {} };

  it("GW-4 the request stores nothing, and it has the arguments as a text", () => {
    expect(JSON.parse(bodyOf(f, conversation(HISTORY)))).toEqual({
      model: "default", max_output_tokens: 100, stream: true, store: false, include: ["reasoning.encrypted_content"], instructions: "rules",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "task" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "I read." }] },
        { type: "function_call", call_id: "1", name: "read", arguments: "{\"path\":\"a\"}" }, { type: "function_call", call_id: "2", name: "read", arguments: "{\"pa" },
        { type: "function_call_output", call_id: "1", output: "A" }, { type: "function_call_output", call_id: "2", output: "no" },
      ],
      tools: [{ type: "function", name: "read", description: "Reads.", parameters: { type: "object" }, strict: false }],
    });
  });
  it("GW-4 reasoning and the phase of a text go back in the same order, with only the known fields", async () => {
    const { blocks } = await read(f, lines([
      item(1, { type: "message", id: "m", phase: "commentary", content: [{ type: "output_text", text: "I look.", annotations: [{}] }] }),
      item(0, { type: "reasoning", id: "r", summary: [{ type: "summary_text", text: "s", new_field: 1 }], encrypted_content: "closed", status: null, new_field: 1 }),
      item(2, { type: "reasoning", id: "r2", summary: [] }), item(3, { type: "function_call", call_id: "c", name: "read", arguments: "{}" }), done,
    ]));
    expect((JSON.parse(bodyOf(f, conversation([{ role: "assistant", blocks }]))) as { input: unknown }).input).toEqual([
      { type: "reasoning", id: "r", summary: [{ type: "summary_text", text: "s" }], encrypted_content: "closed" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "I look." }], phase: "commentary" },
      { type: "function_call", call_id: "c", name: "read", arguments: "{}" },
    ]);
  });
  it("GW-4 a refusal and a content filter are not a normal end, and text after the refusal is readable", async () => {
    const content = [{ type: "refusal", refusal: "No." }, { type: "output_text", text: "Sorry." }];
    expect(await read(f, lines([item(0, { type: "message", content }), done]))).toMatchObject({ end: "refused", blocks: [{ text: "No." }, { text: "Sorry." }] });
    expect((await read(f, lines([{ type: "response.incomplete", response: { incomplete_details: { reason: "content_filter" } } }]))).end).toBe("refused");
  });
  it("GW-4 an item with no end, of an unknown type, or at the place of a different item gives no answer", async () => {
    const call = { type: "function_call", call_id: "c", name: "read", arguments: "{}" };
    await expect(read(f, lines([{ type: "response.output_item.added", output_index: 0 }, done]))).rejects.toThrow("no end");
    await expect(read(f, lines([item(0, { ...call, status: "incomplete" }), done]))).rejects.toThrow("no end");
    await expect(read(f, lines([item(0, { type: "computer_call" }), done]))).rejects.toThrow("unknown type");
    await expect(read(f, lines([item(0, call), item(0, call), done]))).rejects.toThrow("no correct place");
    await expect(read(f, lines([{ type: "response.failed", response: { error: { message: "broken" } } }]))).rejects.toThrow("broken");
  });
});
