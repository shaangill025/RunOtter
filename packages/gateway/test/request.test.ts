import { type ModelFormat, maximumCost, modelPrice } from "@harness/contracts";
import { SAMPLE_MODELS } from "@harness/contracts/testing";
import { describe, expect, it } from "vitest";
import { CallRefused } from "../src/errors.ts";
import { type CheckedRequest, bytesOf, checkRequest } from "../src/request/check.ts";
import { InputLimit } from "../src/request/input-limit.ts";
import { guardNetwork } from "./tools/guard.ts";
import { ALIAS, FORBIDDEN, FORMATS, bodyFor, user } from "./tools/requests.ts";

guardNetwork();

const check = (format: ModelFormat, over: Record<string, unknown> = {}, models = SAMPLE_MODELS) => checkRequest(models, format, bodyFor(format, over), []);
const codeOf = (f: () => unknown): string => {
  try {
    f();
    return "accepted";
  } catch (e) {
    if (e instanceof CallRefused) return e.code;
    throw e;
  }
};
const sent = (r: CheckedRequest) => JSON.parse(bytesOf(r).toString("utf8")) as Record<string, unknown>;
const change = (format: ModelFormat, over: object) => ({ ...SAMPLE_MODELS, aliases: { ...SAMPLE_MODELS.aliases, [ALIAS[format]]: { ...SAMPLE_MODELS.aliases[ALIAS[format]], ...over } } }) as typeof SAMPLE_MODELS;

describe("the strict check of a request", () => {
  it.each(FORBIDDEN)("GW-5 GW-8 refuses %s (%s)", (_, format, over, code) => {
    expect(codeOf(() => check(format, over))).toBe(code);
  });

  it("GW-4 accepts a complete conversation of the own loop in the two formats, and changes no part of it", () => {
    const anthropic = {
      system: [{ type: "text", text: "rules", cache_control: { type: "ephemeral" } }],
      tools: [{ name: "read", description: "Reads", input_schema: { type: "object", properties: { path: { type: "string" } } }, strict: true }],
      tool_choice: { type: "auto", disable_parallel_tool_use: true }, thinking: { type: "adaptive" }, output_config: { effort: "high" },
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "tool_use", id: "t", name: "read", input: { path: "a", cache_control: "text of the agent" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: "x" }], is_error: false, cache_control: { type: "ephemeral", ttl: "5m" } }] },
      ],
    };
    expect(check("anthropic-messages", anthropic).body).toEqual(bodyFor("anthropic-messages", anthropic));
    const openai = {
      instructions: "rules", tools: [{ type: "function", name: "read", description: "Reads", parameters: { type: "object" }, strict: true }], tool_choice: "auto", parallel_tool_calls: false,
      reasoning: { effort: "high", summary: "auto" }, include: ["reasoning.encrypted_content"], text: { format: { type: "text" } },
      input: [
        { role: "user", content: [{ type: "input_text", text: "go" }] },
        { type: "reasoning", id: "r", summary: [], encrypted_content: "e" },
        { type: "message", role: "assistant", id: "m", status: "completed", content: [{ type: "output_text", text: "I read", annotations: [] }] },
        { type: "function_call", id: "f", call_id: "c", name: "read", arguments: "{}", status: "completed" },
        { type: "function_call_output", call_id: "c", output: "x" },
      ],
    };
    expect(check("openai-responses", openai).body).toEqual(bodyFor("openai-responses", openai));
  });

  it("GW-11 adds the maximum of the alias if a request has none, and GW-8 sends the snapshot", () => {
    for (const format of FORMATS) {
      const r = checkRequest(SAMPLE_MODELS, format, JSON.parse(JSON.stringify(bodyFor(format, { max_tokens: undefined, max_output_tokens: undefined }))), []);
      expect(r.max_output_tokens).toBe(8000);
      const field = format === "anthropic-messages" ? "max_tokens" : "max_output_tokens";
      expect(sent(r)).toMatchObject({ [field]: 8000, model: SAMPLE_MODELS.aliases[ALIAS[format]]?.snapshot });
    }
  });

  it("GW-6 states the region and the service level, so a setting of the account has no effect", () => {
    expect(sent(check("anthropic-messages"))).toMatchObject({ service_tier: "standard_only", inference_geo: "sample" });
    expect(sent(check("openai-responses"))).toMatchObject({ service_tier: "default", store: false });
  });

  it("GW-5 a tool of the provider that the policy names is refused too, because it has no price", () => {
    const tools = [{ type: "web_search_20250305", name: "web_search" }];
    const message = (names: string[]) => {
      try {
        checkRequest(SAMPLE_MODELS, "anthropic-messages", bodyFor("anthropic-messages", { tools }), names.map((name) => ({ format: "anthropic-messages" as const, name })));
      } catch (e) {
        return (e as Error).message;
      }
      return "accepted";
    };
    expect(message([])).toMatch(/does not permit/);
    expect(message(["web_search"])).toMatch(/no price/);
    expect(message(["web_search_20250305"])).toMatch(/no price/);
  });

  it("GW-11 accepts exactly the cache time of the alias", () => {
    const hour = { cache_control: { type: "ephemeral", ttl: "1h" } };
    expect(codeOf(() => check("anthropic-messages", hour, change("anthropic-messages", { cache_duration: "1h" })))).toBe("accepted");
    const none = change("anthropic-messages", { cache_duration: "none" });
    expect(codeOf(() => check("anthropic-messages", { cache_control: { type: "ephemeral" } }, none))).toBe("invalid-request");
    expect(codeOf(() => check("openai-responses", { prompt_cache_retention: "24h" }, change("openai-responses", { cache_duration: "24h" })))).toBe("accepted");
  });

  it("GW-2 the message of a refusal contains no value of the request", () => {
    for (const over of [{ sample: "PRIVATE" }, { service_tier: "PRIVATE" }, user({ type: "text", text: 1, x: "PRIVATE" }), { max_tokens: "PRIVATE" }]) {
      let message = "";
      try { check("anthropic-messages", over); } catch (e) { message = (e as Error).message; }
      expect(message).not.toBe("");
      expect(message).not.toContain("PRIVATE");
    }
  });
});

describe("the upper limit of the input", () => {
  const limitOf = (r: CheckedRequest, l = new InputLimit()) => l.of(r, bytesOf(r).length);

  it.each([
    ["emoji", "👩‍👩‍👧‍👦🏳️‍🌈".repeat(200)], ["Chinese", "软件工程".repeat(500)], ["one letter many times", "a".repeat(5000)],
    ["base64", Buffer.from("sample".repeat(700)).toString("base64")], ["control characters", "\u0000\u0001\ud800".repeat(300)],
  ])("GW-3 is not below the bytes of the text: %s", (_, text) => {
    for (const format of FORMATS) {
      const r = check(format, format === "anthropic-messages" ? { messages: [{ role: "user", content: text }] } : { input: text });
      expect(limitOf(r)).toBeGreaterThanOrEqual(Buffer.byteLength(text));
      expect(limitOf(r)).toBe(bytesOf(r).length);
    }
  });

  it("GW-3 counts a large tool definition and the addition of the alias, and is never above the context window", () => {
    const tools = [{ name: "x", input_schema: { description: "d".repeat(50_000) } }];
    expect(limitOf(check("anthropic-messages", { tools }))).toBeGreaterThan(50_000);
    expect(limitOf(check("anthropic-messages", {}, change("anthropic-messages", { input_addition: 777 }))) - limitOf(check("anthropic-messages"))).toBe(777);
    expect(limitOf(check("anthropic-messages", { system: "s".repeat(300_000) }))).toBe(200_000);
  });

  it("GW-3 a later call uses the count of the provider for the unchanged start, and the bytes of the new part", () => {
    const start = [{ role: "user", content: [{ type: "text", text: "a".repeat(9000), cache_control: { type: "ephemeral" } }] }];
    const more = [{ role: "assistant", content: "answer" }, { role: "user", content: "next" }];
    const plain = [{ role: "user", content: [{ type: "text", text: "a".repeat(9000) }] }];
    const l = new InputLimit();
    l.record(check("anthropic-messages", { messages: start }), { fresh: 1000, "cache-write": 200, "cache-read": 30, output: 5 });
    // The mark of the cache moved.
    expect(limitOf(check("anthropic-messages", { messages: [...plain, ...more] }), l)).toBe(1230 + JSON.stringify(more).length);
    // A change of the start, of the rules, of the tools, or of the model makes the count not valid.
    for (const over of [
      { messages: [{ role: "user", content: "b".repeat(9000) }, ...more] }, { messages: [...plain, ...more], system: "new" }, { messages: [...plain, ...more], tools: [{ name: "x", input_schema: {} }] },
    ]) expect(limitOf(check("anthropic-messages", over), l)).toBeGreaterThan(9000);
  });

  it("GW-3 a field of a tool with the name of the cache mark is content and changes the hash", () => {
    const with_ = (value: string) => ({ messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "x", input: { cache_control: value } }] }] });
    const l = new InputLimit();
    l.record(check("anthropic-messages", with_("short")), { fresh: 1, "cache-write": 0, "cache-read": 0, output: 1 });
    expect(limitOf(check("anthropic-messages", with_("long".repeat(1000))), l)).toBeGreaterThan(4000);
  });

  it("GW-3 a long input uses the higher price, also if the prices of the start are lower", () => {
    const alias = SAMPLE_MODELS.aliases["default"];
    if (alias === undefined) throw new Error("no alias");
    const long = { ...alias, long_input: { from_tokens: 1000, prices: { ...alias.prices, fresh: "9000000" } } };
    expect(maximumCost(modelPrice(long), 999, 1)).toBe(maximumCost(modelPrice(alias), 999, 1));
    expect(maximumCost(modelPrice(long), 1000, 1)).toBe(9015n);
  });
});
