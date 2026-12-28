// @req GW-3
import { createHash } from "node:crypto";
import type { TokenUse } from "@harness/contracts";
import type { CheckedRequest } from "./check.ts";
import { type Fields, isFields } from "./shape.ts";

/** A conversation that a provider counted: its first `count` messages with these settings had `tokens` tokens. */
interface Counted { readonly settings: string; readonly count: number; readonly messages: string; readonly tokens: number }

const KEPT = 16;
const hash = (...parts: readonly string[]) => parts.reduce((h, p) => h.update(`${Buffer.byteLength(p)}:`).update(p), createHash("sha256")).digest("hex");

/** The mark of a cache has no tokens, and it moves with each call. Only its known places: the arguments of a tool can have a field with this name. */
function withoutMark(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutMark);
  if (!isFields(value)) return value;
  const { cache_control: _, ...rest } = value;
  return Array.isArray(rest["content"]) ? { ...rest, content: withoutMark(rest["content"]) } : rest;
}

function parts({ alias, body }: CheckedRequest): { settings: Fields; messages: readonly unknown[] } {
  const name = alias.format === "anthropic-messages" ? "messages" : "input";
  const { [name]: messages, cache_control: _, max_tokens: _a, max_output_tokens: _b, ...rest } = body;
  const settings = { ...rest, ...(rest["system"] === undefined ? {} : { system: withoutMark(rest["system"]) }), ...(rest["tools"] === undefined ? {} : { tools: withoutMark(rest["tools"]) }) };
  return { settings, messages: Array.isArray(messages) ? messages : [messages] };
}

/** The hash of the first n messages, for each n. */
function chain(messages: readonly unknown[]): string[] {
  const all = [hash("")];
  for (const m of messages) all.push(hash(all[all.length - 1] ?? "", JSON.stringify(withoutMark(m))));
  return all;
}

/**
 * The upper limit of the input of a call, for the calls of one run. It assumes that a token has one byte or more.
 * Without a model, nobody can show this: a cost above the reservation shows that it was wrong (GW-9).
 */
export class InputLimit {
  readonly #counted: Counted[] = [];

  /** `size`: the number of bytes that the provider gets. */
  of(request: CheckedRequest, size: number): number {
    const { input_addition: addition, context_window: window } = request.alias;
    const { settings, messages } = parts(request);
    const same = hash(request.model_alias, JSON.stringify(settings));
    const all = chain(messages);
    const limits = this.#counted.filter((c) => c.settings === same && all[c.count] === c.messages)
      .map((c) => c.tokens + Buffer.byteLength(JSON.stringify(messages.slice(c.count))));
    return Math.min(size + addition, ...limits.map((n) => n + addition), window);
  }

  /** The provider counted the input of this request. */
  record(request: CheckedRequest, use: TokenUse): void {
    const { settings, messages } = parts(request);
    const all = chain(messages);
    this.#counted.push({
      settings: hash(request.model_alias, JSON.stringify(settings)), count: messages.length, messages: all[messages.length] ?? "",
      tokens: use.fresh + use["cache-write"] + use["cache-read"],
    });
    if (this.#counted.length > KEPT) this.#counted.shift();
  }
}
