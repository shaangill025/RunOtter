import type { ModelFormat } from "@harness/contracts";

export const FORMATS: readonly ModelFormat[] = ["anthropic-messages", "openai-responses"];
export const ALIAS = { "anthropic-messages": "default", "openai-responses": "other" } as const;
export const SNAPSHOT = { "anthropic-messages": "sample-model-1", "openai-responses": "sample-model-2" } as const;

export const bodyFor = (format: ModelFormat, over: Record<string, unknown> = {}): Record<string, unknown> =>
  format === "anthropic-messages"
    ? { model: ALIAS[format], max_tokens: 100, stream: true, messages: [{ role: "user", content: "hello" }], ...over }
    : { model: ALIAS[format], max_output_tokens: 100, stream: true, store: false, input: [{ role: "user", content: "hello" }], ...over };

export const user = (...content: unknown[]) => ({ messages: [{ role: "user", content }] });
const input = (...items: unknown[]) => ({ input: items });
const image = { type: "base64", media_type: "image/png", data: "AAAA" };

/** One field or value for each rule. The provider must receive none of them. */
export const FORBIDDEN: readonly (readonly [string, ModelFormat, Record<string, unknown>, string])[] = [
  ...FORMATS.flatMap((f) => [
    ["an unknown field", f, { sample_new_field: 1 }, "invalid-request"],
    ["a real model name", f, { model: "sample-model-1" }, "unknown-model"],
    ["the alias of the other format", f, { model: ALIAS[f === "openai-responses" ? "anthropic-messages" : "openai-responses"] }, "unknown-model"],
    ["a name of the object prototype", f, { model: "constructor" }, "unknown-model"],
    ["no stream", f, { stream: false }, "invalid-request"],
    ["automatic selection of the service level", f, { service_tier: "auto" }, "invalid-request"],
    ["data about the person", f, { metadata: { user_id: "me" } }, "invalid-request"],
  ] as const),
  ["a maximum above the alias", "anthropic-messages", { max_tokens: 8001 }, "out-of-range"],
  ["a maximum of zero", "anthropic-messages", { max_tokens: 0 }, "invalid-request"],
  ["a different model after an error", "anthropic-messages", { fallbacks: [{ model: "default" }] }, "invalid-request"],
  ["the fast mode", "anthropic-messages", { speed: "fast" }, "invalid-request"],
  ["a different region", "anthropic-messages", { inference_geo: "global" }, "invalid-request"],
  ["a container", "anthropic-messages", { container: "c" }, "invalid-request"],
  ["an MCP server", "anthropic-messages", { mcp_servers: [] }, "invalid-request"],
  ["a compaction by the provider", "anthropic-messages", { context_management: {} }, "invalid-request"],
  ["a cache time with no price", "anthropic-messages", { cache_control: { type: "ephemeral", ttl: "1h" } }, "invalid-request"],
  ["a cache time with no price in a block", "anthropic-messages", user({ type: "text", text: "x", cache_control: { type: "ephemeral", ttl: "1h" } }), "invalid-request"],
  ["an unknown field in a block", "anthropic-messages", user({ type: "text", text: "x", other: 1 }), "invalid-request"],
  ["an image", "anthropic-messages", user({ type: "image", source: image }), "invalid-request"],
  ["an image in a tool result", "anthropic-messages", user({ type: "tool_result", tool_use_id: "t", content: [{ type: "image", source: image }] }), "invalid-request"],
  ["a document", "anthropic-messages", user({ type: "document", source: { type: "url", url: "https://sample.invalid" } }), "invalid-request"],
  ["a result of a tool of the provider", "anthropic-messages", user({ type: "web_search_tool_result", tool_use_id: "t", content: [] }), "invalid-request"],
  ["a web search", "anthropic-messages", { tools: [{ type: "web_search_20250305", name: "web_search" }] }, "server-tool"],
  ["a tool that code of the provider calls", "anthropic-messages", { tools: [{ name: "x", input_schema: {}, allowed_callers: ["code_execution_20260120"] }] }, "invalid-request"],
  ["a maximum above the alias", "openai-responses", { max_output_tokens: 8001 }, "out-of-range"],
  ["storage", "openai-responses", { store: true }, "invalid-request"],
  ["storage by default", "openai-responses", { store: undefined }, "invalid-request"],
  ["a priority service level", "openai-responses", { service_tier: "priority" }, "invalid-request"],
  ["an earlier answer", "openai-responses", { previous_response_id: "r" }, "invalid-request"],
  ["a stored conversation", "openai-responses", { conversation: "c" }, "invalid-request"],
  ["a stored prompt", "openai-responses", { prompt: { id: "p" } }, "invalid-request"],
  ["an operation in the background", "openai-responses", { background: true }, "invalid-request"],
  ["a compaction by the provider", "openai-responses", { context_management: [] }, "invalid-request"],
  ["a mode with a different price", "openai-responses", { reasoning: { mode: "pro" } }, "invalid-request"],
  ["automatic removal of input", "openai-responses", { truncation: "auto" }, "invalid-request"],
  ["a cache time with no price", "openai-responses", { prompt_cache_retention: "24h" }, "invalid-request"],
  ["other cache settings", "openai-responses", { prompt_cache_options: { ttl: "12h" } }, "invalid-request"],
  ["a stored item", "openai-responses", input({ type: "item_reference", id: "i" }), "invalid-request"],
  ["an image", "openai-responses", input({ role: "user", content: [{ type: "input_image", image_url: "https://sample.invalid" }] }), "invalid-request"],
  ["a file in a tool result", "openai-responses", input({ type: "function_call_output", call_id: "c", output: [{ type: "input_file", file_id: "f" }] }), "invalid-request"],
  ["an unknown item", "openai-responses", input({ type: "web_search_call", id: "i" }), "invalid-request"],
  ["a web search", "openai-responses", { tools: [{ type: "web_search" }] }, "server-tool"],
  ["an MCP server", "openai-responses", { tools: [{ type: "mcp", server_label: "x", server_url: "https://sample.invalid" }] }, "server-tool"],
];
