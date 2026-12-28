// @req GW-8, GW-9
import { type ModelFormat, type TokenUse, zTokenUse } from "@harness/contracts";
import { type Fields, isFields } from "./request/shape.ts";

/** A longer event is not read. The answer still goes to the client, and the use is then not known. */
const MAX_EVENT = 64 * 1024 * 1024;
const LF = 0x0a;

/** Reads server-sent events from bytes in pieces of each size. An event counts only after its empty line. */
class EventReader {
  #pieces: Uint8Array[] = [];
  #size = 0;
  #data: string[] = [];

  *read(chunk: Uint8Array): Generator<string> {
    let from = 0;
    for (let at = chunk.indexOf(LF); at >= 0; at = chunk.indexOf(LF, from)) {
      const line = Buffer.concat([...this.#pieces, chunk.subarray(from, at)]).toString("utf8").replace(/\r$/, "");
      this.#pieces = [];
      from = at + 1;
      if (line.startsWith("data:")) this.#data.push(line.slice(line[5] === " " ? 6 : 5));
      else if (line === "") {
        if (this.#data.length > 0) yield this.#data.join("\n");
        this.#data = [];
        this.#size = 0;
      }
    }
    if (from < chunk.length) this.#pieces.push(chunk.slice(from));
    this.#size += chunk.length;
    if (this.#size > MAX_EVENT) throw new Error("an event of the stream is too large");
  }
}

const inside = (v: unknown, name: string): Fields => (isFields(v) && isFields(v[name]) ? v[name] : {});
/** A count that the provider does not state is zero. A count that is not a number makes the use not valid. */
const count = (v: unknown): number => (v === undefined || v === null ? 0 : typeof v === "number" ? v : NaN);
const valid = (use: TokenUse): TokenUse | undefined => (zTokenUse.safeParse(use).success ? use : undefined);

/** `error`: the provider stopped the call after the status 200. */
export type StreamState = "open" | "complete" | "error" | "unreadable";

/**
 * Reads the use and the model of one streamed answer. It believes only a complete stream: after an interruption,
 * a partial count is not the cost.
 */
export class UsageReader {
  state: StreamState = "open";
  readonly #format: ModelFormat;
  readonly #events = new EventReader();
  readonly #models = new Set<string>();
  #usage: Fields = {};
  #outputIsFinal = false;

  constructor(format: ModelFormat) {
    this.#format = format;
  }

  push(chunk: Uint8Array): void {
    if (this.state !== "open") return;
    try {
      for (const text of this.#events.read(chunk)) {
        const event: unknown = JSON.parse(text);
        if (!isFields(event)) throw new Error("an event is not an object");
        if (this.#format === "anthropic-messages") this.#anthropic(event);
        else this.#openai(event);
        // The state can change in the two methods, and the compiler does not see it.
        if ((this.state as StreamState) !== "open") return;
      }
    } catch {
      this.state = "unreadable";
    }
  }

  #model(name: unknown): void {
    if (typeof name === "string" && name !== "") this.#models.add(name);
  }

  #anthropic(event: Fields): void {
    const { type } = event;
    if (type === "message_start") {
      const message = inside(event, "message");
      this.#model(message["model"]);
      this.#usage = { ...inside(message, "usage") };
    } else if (type === "message_delta") {
      // The counts are the ones of the full message until now, and not a difference.
      for (const [name, value] of Object.entries(inside(event, "usage"))) if (value !== null) this.#usage[name] = value;
      this.#outputIsFinal ||= inside(event, "usage")["output_tokens"] !== undefined;
    } else if (type === "message_stop") this.state = "complete";
    else if (type === "error") this.state = "error";
  }

  #openai(event: Fields): void {
    const { type } = event;
    const response = inside(event, "response");
    this.#model(response["model"]);
    if (type === "response.completed" || type === "response.incomplete") {
      this.#usage = inside(response, "usage");
      this.#outputIsFinal = true;
      this.state = "complete";
    } else if (type === "error" || type === "response.failed") this.state = "error";
  }

  /** The use, if the stream is complete and states it. */
  use(): TokenUse | undefined {
    const u = this.#usage;
    if (this.state !== "complete" || !this.#outputIsFinal || typeof u["input_tokens"] !== "number" || typeof u["output_tokens"] !== "number") return undefined;
    const details = inside(u, "output_tokens_details");
    if (this.#format === "anthropic-messages") {
      const reasoning = details["thinking_tokens"];
      return valid({
        fresh: u["input_tokens"], "cache-write": count(u["cache_creation_input_tokens"]), "cache-read": count(u["cache_read_input_tokens"]), output: u["output_tokens"],
        ...(typeof reasoning === "number" ? { reasoning } : {}),
      });
    }
    // Here, the number of input tokens contains the ones of the cache.
    const cache = inside(u, "input_tokens_details");
    const write = count(cache["cache_write_tokens"]);
    const read = count(cache["cached_tokens"]);
    const reasoning = details["reasoning_tokens"];
    return valid({ fresh: u["input_tokens"] - write - read, "cache-write": write, "cache-read": read, output: u["output_tokens"], ...(typeof reasoning === "number" ? { reasoning } : {}) });
  }

  /** The model that the provider reported. If one of the names is different from the snapshot, it is this one. */
  model(snapshot: string): string | undefined {
    return [...this.#models].find((m) => m !== snapshot) ?? [...this.#models][0];
  }
}
