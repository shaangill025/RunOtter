// @req GW-4, GW-5, GW-11
import type { ModelAlias } from "@harness/contracts";
import { type Shape, byType, data, either, fields, flag, list, one, positive, refuse, text } from "./shape.ts";

/** The size in tokens of an image or a document has no relation to its bytes, so it has no upper limit here. */
const NO_LIMIT = refuse("an image or a document has no known upper limit of tokens");

/** The body of `POST /v1/messages`. `tool` examines a tool that is not a function of the caller. */
export function anthropicShape(alias: ModelAlias, providerTool: Shape): Shape {
  const cache_control: Shape = (v, at) => {
    const c = fields({ type: one("ephemeral") }, { ttl: one("5m", "1h") })(v, at) as { ttl?: string };
    // Without `ttl`, the provider uses five minutes.
    return (c.ttl ?? "5m") === alias.cache_duration ? c : refuse(`the alias has no price for this cache time; it has ${alias.cache_duration}`)(v, at);
  };
  const type = text;
  const textBlock = fields({ type, text }, { cache_control, citations: one(null) });
  const textBlocks = list(byType({ text: textBlock, image: NO_LIMIT, document: NO_LIMIT }));
  const block = byType({
    text: textBlock, image: NO_LIMIT, document: NO_LIMIT,
    thinking: fields({ type, thinking: text, signature: text }),
    redacted_thinking: fields({ type, data: text }),
    tool_use: fields({ type, id: text, name: text, input: data }, { cache_control, caller: fields({ type: one("direct") }) }),
    tool_result: fields({ type, tool_use_id: text }, { content: either(text, textBlocks), is_error: flag, cache_control }),
  });
  const customTool = fields({ name: text, input_schema: data }, { type: one("custom"), description: text, strict: flag, eager_input_streaming: flag, cache_control });
  const tool: Shape = (v, at) => ((v as { type?: unknown } | null)?.type ?? "custom") === "custom" ? customTool(v, at) : providerTool(v, at);
  const parallel = { disable_parallel_tool_use: flag };
  const display = { display: one("summarized", "omitted") };
  return fields(
    { model: text, messages: list(fields({ role: one("user", "assistant", "system"), content: either(text, list(block)) })), stream: one(true) },
    {
      max_tokens: positive, system: either(text, textBlocks), tools: list(tool), stop_sequences: list(text), cache_control,
      tool_choice: byType({ auto: fields({ type }, parallel), any: fields({ type }, parallel), tool: fields({ type, name: text }, parallel), none: fields({ type }) }),
      thinking: byType({
        enabled: fields({ type, budget_tokens: positive }, display), adaptive: fields({ type }, display),
        disabled: fields({ type }), between_tools: fields({ type }),
      }),
      output_config: fields({}, { effort: one("low", "medium", "high", "xhigh", "max"), format: fields({ type: one("json_schema"), schema: data }) }),
      // A different value has a different price or a different place.
      service_tier: one("standard_only"), speed: one("standard"), inference_geo: one(alias.region),
    },
  );
}
