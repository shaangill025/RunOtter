// @req GW-4
import type { Answer, AnswerEnd, AnswerReader, AssistantBlock, FormatAdapter, Message } from "../messages.ts";
import { type Fields, broken, callOf, complete, countIn, fieldsOf, isEmpty, isFields, textIn } from "./data.ts";

/** The IDs of messages and calls are left out: the provider stores nothing, so it does not know them. */
function itemsOf(block: AssistantBlock): Fields[] {
  switch (block.type) {
    case "text": return [{ type: "message", role: "assistant", content: [{ type: "output_text", text: block.text }], ...(block.phase === undefined ? {} : { phase: block.phase }) }];
    case "call": return [{ type: "function_call", call_id: block.id, name: block.name, arguments: "input" in block ? JSON.stringify(block.input) : block.invalid }];
    case "reasoning": return block.format === "openai-responses" ? [block.native] : [];
  }
}
function inputOf(m: Message): Fields[] {
  if (m.role === "user") return [{ type: "message", role: "user", content: [{ type: "input_text", text: m.text }] }];
  if (m.role === "assistant") return m.blocks.flatMap(itemsOf);
  return m.results.map((r) => ({ type: "function_call_output", call_id: r.id, output: r.text }));
}

const listOf = (v: unknown): Fields[] => (Array.isArray(v) ? v.map(fieldsOf) : []);
/**
 * Only the fields that the gateway permits. A new field of the provider would make each later call fail. Reasoning without
 * its closed form cannot go back, because the provider stored nothing.
 */
function reasoningOf(item: Fields): AssistantBlock[] {
  const parts = (name: string, type: string) => listOf(item[name]).filter((p) => p["type"] === type).map((p) => ({ type, text: textIn(p, "text") }));
  const content = parts("content", "reasoning_text"), encrypted = item["encrypted_content"];
  if (typeof encrypted !== "string") return [];
  return [{
    type: "reasoning", format: "openai-responses",
    native: { type: "reasoning", id: textIn(item, "id"), summary: parts("summary", "summary_text"), ...(content.length > 0 ? { content } : {}), encrypted_content: encrypted },
  }];
}

const stopped = ({ code, message }: Fields) => broken(`the provider stopped the answer: ${String(code)}: ${String(message)}`, code === "server_error" || code === "rate_limit_exceeded");

/**
 * The stream of `POST /v1/responses`. Each `done` event contains its full item, so the reader does not use the parts. An
 * unknown event has no effect. An unknown item is an error, because it cannot go back.
 */
class Reader implements AnswerReader {
  readonly #items = new Map<number, Fields>();
  readonly #added = new Set<number>();
  #last = -1;

  push(event: Fields): Answer | undefined {
    const { sequence_number: n, output_index: at } = event;
    if (typeof n === "number") {
      // A repeated event.
      if (n <= this.#last) return undefined;
      this.#last = n;
    }
    switch (event["type"]) {
      case "response.output_item.added":
        if (typeof at === "number") this.#added.add(at);
        return undefined;
      case "response.output_item.done":
        if (typeof at !== "number" || !isFields(event["item"]) || this.#items.has(at)) return broken("an item of the answer has no correct place");
        this.#items.set(at, event["item"]);
        return undefined;
      case "response.completed": return this.#answer(fieldsOf(event["response"]), "done");
      case "response.incomplete": {
        const response = fieldsOf(event["response"]);
        return this.#answer(response, fieldsOf(response["incomplete_details"])["reason"] === "content_filter" ? "refused" : "cut");
      }
      case "response.failed": return stopped(fieldsOf(fieldsOf(event["response"])["error"]));
      case "error": return stopped(event);
      default: return undefined;
    }
  }

  #answer(response: Fields, end: AnswerEnd): Answer {
    const items = [...this.#items].sort(([a], [b]) => a - b).map(([, item]) => item);
    if (end === "done" && ([...this.#added].some((i) => !this.#items.has(i)) || items.some((i) => i["status"] === "incomplete"))) broken("an item has no end");
    let refused = false;
    const blocks = items.flatMap((item): AssistantBlock[] => {
      if (item["type"] === "function_call") return [{ type: "call", ...callOf(textIn(item, "call_id"), textIn(item, "name"), textIn(item, "arguments")) }];
      if (item["type"] === "reasoning") return reasoningOf(item);
      if (item["type"] !== "message") return broken("the answer has an item of an unknown type");
      const phase = typeof item["phase"] === "string" ? { phase: item["phase"] } : {};
      return listOf(item["content"]).map((p) => {
        if (p["type"] === "output_text") return { type: "text", text: textIn(p, "text"), ...phase };
        if (p["type"] !== "refusal") broken("the answer has a part of an unknown type");
        refused = true;
        return { type: "text", text: textIn(p, "refusal"), ...phase };
      });
    });
    const usage = fieldsOf(response["usage"]);
    const ended = (): AnswerEnd => {
      if (end !== "done") return end;
      if (refused) return "refused";
      return blocks.some((b) => b.type === "call") ? "tools" : "done";
    };
    return complete({
      end: ended(), blocks: blocks.filter((b) => !isEmpty(b)),
      // Here, the number of input tokens contains the ones of the cache.
      ...(typeof usage["input_tokens"] === "number" && typeof usage["output_tokens"] === "number"
        ? { usage: { input_tokens: countIn(usage, "input_tokens"), output_tokens: countIn(usage, "output_tokens") } } : {}),
      ...(typeof response["model"] === "string" ? { model: response["model"] } : {}),
    });
  }
}

export const openai: FormatAdapter = {
  body: (c) => ({
    model: c.model, max_output_tokens: c.max_output_tokens, stream: true,
    // The provider keeps no data, so it gives its reasoning in a closed form, and the loop sends it back.
    store: false, include: ["reasoning.encrypted_content"],
    instructions: c.system, input: c.messages.flatMap(inputOf),
    // Without `strict: false`, the provider can change the schema and make each field necessary.
    tools: c.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.schema, strict: false })),
  }),
  reader: () => new Reader(),
};
