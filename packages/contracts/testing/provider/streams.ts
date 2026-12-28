import type { TokenUse, zModelFormat } from "../../src/index.ts";
import type { z } from "zod";

export type ModelFormat = z.infer<typeof zModelFormat>;
export type ReplyPart = { readonly type: "text"; readonly text: string } | { readonly type: "tool"; readonly name: string; readonly input: unknown };

export interface ModelReply {
  readonly model: string;
  readonly parts: readonly ReplyPart[];
  /** `undefined`: the stream reports no use. */
  readonly use: TokenUse | undefined;
  /** The answer stopped at the output limit. */
  readonly cut?: boolean;
  /** After the parts comes an error event and not the end. The status was 200 already. */
  readonly error?: string;
}

/** Increase this if the form of a stream changes. */
export const STREAMS_VERSION = 1;

type Data = { readonly type: string } & Readonly<Record<string, unknown>>;

/** Two pieces, so that a client that reads only the first one has an incorrect result. */
const halves = (s: string): readonly string[] => { const m = Math.ceil(s.length / 2); return [s.slice(0, m), s.slice(m)]; };

function anthropic({ model, parts, use, cut, error }: ModelReply): Data[] {
  const input = use && { input_tokens: use.fresh, cache_creation_input_tokens: use["cache-write"], cache_read_input_tokens: use["cache-read"] };
  const message = { id: "msg_sample", type: "message", role: "assistant", content: [], model, stop_reason: null, stop_sequence: null, ...(input && { usage: { ...input, output_tokens: 1 } }) };
  const blocks = parts.flatMap((p, index): Data[] => [
    { type: "content_block_start", index, content_block: p.type === "text" ? { type: "text", text: "" } : { type: "tool_use", id: `toolu_${index}`, name: p.name, input: {} } },
    ...halves(p.type === "text" ? p.text : JSON.stringify(p.input)).map((s) =>
      ({ type: "content_block_delta", index, delta: p.type === "text" ? { type: "text_delta", text: s } : { type: "input_json_delta", partial_json: s } })),
    { type: "content_block_stop", index },
  ]);
  const stop_reason = cut === true ? "max_tokens" : parts.some((p) => p.type === "tool") ? "tool_use" : "end_turn";
  return [
    { type: "message_start", message }, { type: "ping" }, { type: "sample_unknown_event", value: 1 }, ...blocks,
    ...(error === undefined
      ? [{ type: "message_delta", delta: { stop_reason, stop_sequence: null }, ...(use && { usage: { output_tokens: use.output } }) }, { type: "message_stop" }]
      : [{ type: "error", error: { type: "overloaded_error", message: error } }]),
  ];
}

function openai({ model, parts, use, cut, error }: ModelReply): Data[] {
  const items = parts.map((p, i) => p.type === "text"
    ? { type: "message", id: `msg_${i}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: p.text, annotations: [] }] }
    : { type: "function_call", id: `fc_${i}`, call_id: `call_${i}`, name: p.name, arguments: JSON.stringify(p.input), status: "completed" });
  const response = (status: string, over = {}) => ({ id: "resp_sample", object: "response", model, status, output: [], ...over });
  const events = parts.flatMap((p, output_index): Data[] => {
    const at = { output_index, item_id: items[output_index]?.id };
    const item = { ...items[output_index], status: "in_progress", ...(p.type === "text" ? { content: [] } : { arguments: "" }) };
    const done = { type: "response.output_item.done", output_index, item: items[output_index] };
    if (p.type === "tool") {
      const all = JSON.stringify(p.input);
      return [
        { type: "response.output_item.added", output_index, item }, ...halves(all).map((delta) => ({ type: "response.function_call_arguments.delta", ...at, delta })),
        { type: "response.function_call_arguments.done", ...at, arguments: all }, done,
      ];
    }
    const text = { ...at, content_index: 0 };
    return [
      { type: "response.output_item.added", output_index, item }, { type: "response.content_part.added", ...text, part: { type: "output_text", text: "", annotations: [] } },
      ...halves(p.text).map((delta) => ({ type: "response.output_text.delta", ...text, delta, logprobs: [] })),
      { type: "response.output_text.done", ...text, text: p.text, logprobs: [] },
      { type: "response.content_part.done", ...text, part: { type: "output_text", text: p.text, annotations: [] } }, done,
    ];
  });
  // Here, the number of input tokens contains the ones of the cache. In the other format, it does not.
  const input = use && use.fresh + use["cache-write"] + use["cache-read"];
  const usage = use && input !== undefined && {
    input_tokens: input, input_tokens_details: { cached_tokens: use["cache-read"], cache_write_tokens: use["cache-write"] },
    output_tokens: use.output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: input + use.output,
  };
  const status = cut === true ? "incomplete" : "completed";
  const end: Data = error === undefined
    ? { type: `response.${status}`, response: response(status, { output: items, ...(usage && { usage }), ...(cut === true && { incomplete_details: { reason: "max_output_tokens" } }) }) }
    : { type: "error", code: "server_error", message: error, param: null };
  return [
    { type: "response.created", response: response("in_progress") }, { type: "response.in_progress", response: response("in_progress") },
    { type: "response.sample_unknown_event", value: 1 }, ...events, end,
  ].map((e, sequence_number) => ({ ...e, sequence_number }));
}

/**
 * The events of one answer. Written by hand from the public descriptions of the two formats, with an unknown event,
 * because a client must accept one. They do not show that a provider follows its description.
 */
export function streamEvents(format: ModelFormat, reply: ModelReply): readonly string[] {
  return (format === "anthropic-messages" ? anthropic : openai)(reply).map((d) => `event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`);
}
