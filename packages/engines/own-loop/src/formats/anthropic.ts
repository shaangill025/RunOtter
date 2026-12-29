// @req GW-4
import type { Answer, AnswerEnd, AnswerReader, AssistantBlock, Conversation, FormatAdapter, Message } from "../messages.ts";
import { type Fields, broken, callOf, complete, countIn, fieldsOf, isEmpty, textIn } from "./data.ts";

const ENDS: ReadonlyMap<unknown, AnswerEnd> = new Map<unknown, AnswerEnd>([
  ["end_turn", "done"], ["stop_sequence", "done"], ["tool_use", "tools"], ["max_tokens", "cut"], ["model_context_window_exceeded", "cut"], ["refusal", "refused"],
]);

function contentOf(block: AssistantBlock): Fields[] {
  switch (block.type) {
    case "text": return [{ type: "text", text: block.text }];
    // The format needs an object, also for arguments that are not one.
    case "call": return [{ type: "tool_use", id: block.id, name: block.name, input: "input" in block ? block.input : { INVALID_JSON: block.invalid } }];
    case "reasoning": return block.format === "anthropic-messages" ? [block.native] : [];
  }
}
function messageOf(m: Message): Fields {
  if (m.role === "user") return { role: "user", content: [{ type: "text", text: m.text }] };
  if (m.role === "assistant") return { role: "assistant", content: m.blocks.flatMap(contentOf) };
  // All results of one answer are in one message.
  return { role: "user", content: m.results.map((r) => ({ type: "tool_result", tool_use_id: r.id, content: r.text, ...(r.ok ? {} : { is_error: true }) })) };
}

type Open =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; json: string }
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string };
interface Place { readonly block: Open; closed: boolean }

/** The stream of `POST /v1/messages`. An unknown event has no effect. An unknown block is an error, because it cannot go back. */
class Reader implements AnswerReader {
  readonly #blocks: Place[] = [];
  #model: string | undefined;
  #usage: Record<string, unknown> = {};
  #stop: string | undefined;
  #started = false;

  push(event: Fields): Answer | undefined {
    switch (event["type"]) {
      case "message_start": {
        if (this.#started) broken("the answer starts two times");
        this.#started = true;
        const message = fieldsOf(event["message"]);
        if (typeof message["model"] === "string") this.#model = message["model"];
        this.#usage = { ...fieldsOf(message["usage"]) };
        return undefined;
      }
      case "content_block_start": this.#open(event); return undefined;
      case "content_block_delta": this.#add(event); return undefined;
      case "content_block_stop": this.#at(event).closed = true; return undefined;
      case "message_delta": {
        const { stop_reason: stop } = fieldsOf(event["delta"]);
        if (typeof stop === "string") this.#stop = stop;
        // The counts are for the full message, and not a difference.
        for (const [name, v] of Object.entries(fieldsOf(event["usage"]))) if (v !== null) this.#usage[name] = v;
        return undefined;
      }
      case "message_stop": return this.#answer();
      case "error": {
        const { type, message } = fieldsOf(event["error"]);
        return broken(`the provider stopped the answer: ${String(type)}: ${String(message)}`, ["overloaded_error", "api_error", "rate_limit_error", "timeout_error"].includes(String(type)));
      }
      default: return undefined;
    }
  }

  #at({ index }: Fields): Place {
    const b = typeof index === "number" ? this.#blocks[index] : undefined;
    return b === undefined || b.closed ? broken("an event is for a block that is not open") : b;
  }

  #open(event: Fields): void {
    if (event["index"] !== this.#blocks.length || !this.#started) broken("the blocks have an incorrect order");
    const b = fieldsOf(event["content_block"]);
    const start = (name: string) => { const v = b[name]; return typeof v === "string" ? v : ""; };
    const block = (): Open => {
      switch (b["type"]) {
        case "text": return { type: "text", text: start("text") };
        case "tool_use": return { type: "tool_use", id: textIn(b, "id"), name: textIn(b, "name"), json: "" };
        case "thinking": return { type: "thinking", thinking: start("thinking"), signature: start("signature") };
        case "redacted_thinking": return { type: "redacted_thinking", data: textIn(b, "data") };
        default: return broken("the answer has a block of an unknown type");
      }
    };
    this.#blocks.push({ block: block(), closed: false });
  }

  #add(event: Fields): void {
    const { block: b } = this.#at(event), d = fieldsOf(event["delta"]);
    if (b.type === "text" && d["type"] === "text_delta") b.text += textIn(d, "text");
    else if (b.type === "tool_use" && d["type"] === "input_json_delta") b.json += textIn(d, "partial_json");
    else if (b.type === "thinking" && d["type"] === "thinking_delta") b.thinking += textIn(d, "thinking");
    else if (b.type === "thinking" && d["type"] === "signature_delta") b.signature += textIn(d, "signature");
    // A text can have a part that has no effect, for example a citation. A call cannot.
    else if (b.type !== "text") broken("a block has an unknown part");
  }

  #answer(): Answer {
    const end = ENDS.get(this.#stop);
    if (end === undefined) return broken(`the answer has an unknown end: ${String(this.#stop)}`);
    if ((end === "tools" || end === "done") && this.#blocks.some((b) => !b.closed)) broken("a block has no end");
    const u = this.#usage;
    return complete({
      end,
      blocks: this.#blocks.map(({ block: b }): AssistantBlock => {
        if (b.type === "text") return b;
        // A tool with no parameters has no text for its arguments.
        if (b.type === "tool_use") return { type: "call", ...callOf(b.id, b.name, b.json === "" ? "{}" : b.json) };
        return { type: "reasoning", format: "anthropic-messages", native: { ...b } };
      }).filter((b) => !isEmpty(b)),
      ...(typeof u["input_tokens"] === "number" && typeof u["output_tokens"] === "number" ? {
        usage: {
          input_tokens: countIn(u, "input_tokens") + countIn(u, "cache_creation_input_tokens") + countIn(u, "cache_read_input_tokens"),
          output_tokens: countIn(u, "output_tokens"),
        },
      } : {}),
      ...(this.#model === undefined ? {} : { model: this.#model }),
    });
  }
}

/** The gateway refuses a cache time that has no price. The format has only two times. */
function cacheOf({ cache_duration: ttl }: Conversation): Fields {
  return ttl === "5m" || ttl === "1h" ? { cache_control: { type: "ephemeral", ttl } } : {};
}

export const anthropic: FormatAdapter = {
  body: (c) => ({
    model: c.model, max_tokens: c.max_output_tokens, stream: true, system: c.system, messages: c.messages.map(messageOf),
    // The parts of the arguments arrive immediately. The loop examines the full arguments itself.
    tools: c.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema, eager_input_streaming: true })),
    ...cacheOf(c),
  }),
  reader: () => new Reader(),
};
