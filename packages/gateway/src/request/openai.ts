// @req GW-4, GW-5, GW-11
import type { ModelAlias } from "@harness/contracts";
import { type Shape, byType, data, decimal, either, fields, flag, list, one, positive, refuse, text } from "./shape.ts";

const NO_LIMIT = refuse("an image or a file has no known upper limit of tokens");
const STORED = refuse("the gateway cannot see the size of data that the provider stored");

/** The body of `POST /v1/responses`. Fields that point to data of the provider are not in it: their size is not known. */
export function openaiShape(alias: ModelAlias, providerTool: Shape): Shape {
  const type = text;
  const state = { id: text, status: text };
  const inputText = fields({ type, text });
  const none = list(refuse("must be empty"), 0);
  const part = byType({
    input_text: inputText, input_image: NO_LIMIT, input_file: NO_LIMIT,
    output_text: fields({ type, text }, { annotations: none, logprobs: none }), refusal: fields({ type, refusal: text }),
  });
  const item = byType({
    message: fields({ role: one("user", "assistant", "system", "developer"), content: either(text, list(part)) }, { type, phase: text, ...state }),
    function_call: fields({ type, call_id: text, name: text, arguments: text }, state),
    function_call_output: fields({ type, call_id: text, output: either(text, list(byType({ input_text: inputText, input_image: NO_LIMIT, input_file: NO_LIMIT }))) }, state),
    reasoning: fields({ type, summary: list(fields({ type: one("summary_text"), text })) }, {
      content: list(fields({ type: one("reasoning_text"), text })), encrypted_content: (v, at) => (v === null ? v : text(v, at)), ...state,
    }),
    item_reference: STORED,
  }, "message");
  const functionTool = fields({ type, name: text, parameters: data }, { description: text, strict: flag });
  const tool: Shape = (v, at) => ((v as { type?: unknown } | null)?.type === "function" ? functionTool(v, at) : providerTool(v, at));
  return fields(
    { model: text, input: either(text, list(item)), stream: one(true), store: one(false) },
    {
      max_output_tokens: positive, instructions: text, tools: list(tool), parallel_tool_calls: flag,
      tool_choice: either(one("none", "auto", "required"), fields({ type: one("function"), name: text })),
      reasoning: fields({}, { effort: one("none", "minimal", "low", "medium", "high", "xhigh", "max"), summary: one("auto", "concise", "detailed") }),
      include: list(one("reasoning.encrypted_content")),
      text: fields({}, {
        format: byType({ text: fields({ type }), json_object: fields({ type }), json_schema: fields({ type, name: text, schema: data }, { description: text, strict: flag }) }),
        verbosity: one("low", "medium", "high"),
      }),
      stream_options: fields({}, { include_obfuscation: flag }), temperature: decimal, top_p: decimal, prompt_cache_key: text,
      prompt_cache_retention: alias.cache_duration === "24h" ? one("24h") : refuse("the alias has no price for this cache time"),
      service_tier: one("default"), truncation: one("disabled"),
    },
  );
}
