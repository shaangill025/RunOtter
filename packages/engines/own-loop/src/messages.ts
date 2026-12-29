// @req GW-4
import type { ModelFormat } from "@harness/contracts";

/** A call of a tool. `invalid`: the arguments are not one JSON object, so the call never operates. The text goes back to the model. */
export type ToolCall = { readonly id: string; readonly name: string } & ({ readonly input: Readonly<Record<string, unknown>> } | { readonly invalid: string });

export type AssistantBlock =
  /** `phase` exists only in the OpenAI format. It must go back without a change. */
  | { readonly type: "text"; readonly text: string; readonly phase?: string }
  | ({ readonly type: "call" } & ToolCall)
  /** Data of one provider that nobody else can read. It is correct only while no message before it changes. */
  | { readonly type: "reasoning"; readonly format: ModelFormat; readonly native: Readonly<Record<string, unknown>> };

/** `text` starts with a line of the harness. All after this line is data (SEC-3). */
export interface CallResult { readonly id: string; readonly ok: boolean; readonly text: string }

/** One conversation for the two formats. A `tools` message has exactly the results of the calls of the message before it. */
export type Message =
  | { readonly role: "user"; readonly text: string }
  | { readonly role: "assistant"; readonly blocks: readonly AssistantBlock[] }
  | { readonly role: "tools"; readonly results: readonly CallResult[] };

export interface ToolDefinition { readonly name: string; readonly description: string; readonly schema: Readonly<Record<string, unknown>> }

export interface Conversation {
  readonly model: string;
  readonly max_output_tokens: number;
  readonly cache_duration: "none" | "5m" | "1h" | "24h";
  /** The rules of the harness. Only the harness writes this text. */
  readonly system: string;
  readonly tools: readonly ToolDefinition[];
  readonly messages: readonly Message[];
}

/**
 * `tools`: the model waits for the results of its calls. `cut`: the answer stopped at a limit, so its last part can be
 * absent. `refused`: the model or its provider refused the request.
 */
export type AnswerEnd = "done" | "tools" | "cut" | "refused";
export interface Answer {
  readonly end: AnswerEnd;
  readonly blocks: readonly AssistantBlock[];
  /** All input, also the part from a cache. Absent if the provider did not report it. */
  readonly usage?: { readonly input_tokens: number; readonly output_tokens: number };
  readonly model?: string;
}

/** The stream ended before the answer was complete, or the harness cannot read it. No call of it operates. */
export class BrokenAnswer extends Error {
  override readonly name = "BrokenAnswer";
  /** The cause is the connection or the load of the provider. For each other cause, a new call would only cost more. */
  readonly again: boolean;
  constructor(message: string, again: boolean, options?: ErrorOptions) {
    super(message, options);
    this.again = again;
  }
}

/** Reads the events of one stream. `push` gives the answer only at the end event of the format. */
export interface AnswerReader { push(event: Readonly<Record<string, unknown>>): Answer | undefined }

/** One native format of a provider (GW-4). */
export interface FormatAdapter {
  body(conversation: Conversation): Record<string, unknown>;
  reader(): AnswerReader;
}
