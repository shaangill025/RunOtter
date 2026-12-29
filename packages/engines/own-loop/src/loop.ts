// @req GW-1, RUN-5, CTX-3, CTX-4, CTX-5, CTX-7
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type Delivery, type EngineAdapter, type EngineCapabilities, type EngineEvent, type EngineSession, type ModelAlias, type PreparedEngine, type RunContext,
  type StopReason, deliveryErrors,
} from "@harness/contracts";
import { startOf } from "./cut.ts";
import { type ModelCall, bodyOf, callModel } from "./client.ts";
import { compact } from "./compaction.ts";
import { readFinal } from "./final.ts";
import { Marks } from "./marks.ts";
import type { Answer, AssistantBlock, Conversation, Message } from "./messages.ts";
import { firstMessage, systemPrompt } from "./prompt.ts";
import { ToolStillOperates, runCall, toolsOf, untilStop } from "./tools.ts";

export interface LoopModel extends Pick<ModelAlias, "format" | "context_window" | "input_addition" | "max_output_tokens" | "cache_duration"> {
  /** The name of the alias in `models.yaml`. The gateway knows the model behind it. */
  readonly alias: string;
}
export interface LoopOptions {
  readonly model: LoopModel;
  /** For tests. */
  readonly wait?: ModelCall["wait"];
  readonly mark?: string;
  readonly grace_ms?: number;
}

/** A cause that the run record can show. */
class LoopError extends Error {
  override readonly name = "LoopError";
}

const CORRECTIONS = 2;
const CUTS = 2;

/** A queue between the loop and its reader. */
class Events implements AsyncIterable<EngineEvent> {
  readonly #waiting: EngineEvent[] = [];
  #wake: (() => void) | undefined;
  #ended = false;
  readonly #abandoned: () => void;

  constructor(abandoned: () => void) {
    this.#abandoned = abandoned;
  }
  add(e: EngineEvent): void {
    if (this.#ended) return;
    this.#waiting.push(e);
    this.#ended = e.type === "result";
    this.#wake?.();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<EngineEvent> {
    try {
      for (;;) {
        const e = this.#waiting.shift();
        if (e !== undefined) yield e;
        else if (this.#ended) return;
        else await new Promise<void>((r) => { this.#wake = r; });
      }
    } finally {
      // Nobody can record an action after this, so no action can start.
      this.#abandoned();
    }
  }
}

/** The engine of the harness. It operates in the process of the harness, and its tools operate in the sandbox. */
export class OwnLoop implements EngineAdapter {
  readonly id = "own-loop";
  readonly #options: LoopOptions;
  readonly #prepared = new Map<PreparedEngine, RunContext>();

  constructor(options: LoopOptions) {
    this.#options = options;
  }

  /** What the code intends. Only a contract test makes a capability count (ASR-9). */
  capabilities(): EngineCapabilities {
    const request = { availability: "enabled", mediation: "request" } as const;
    const absent = { availability: "unavailable", by: "not-present" } as const;
    return {
      // The gate does not see the effects of a child process of `bash`: the sandbox limits them (ASR-6).
      candidate: true, operations: { file: request, shell: request, network: absent, mcp: absent, hostedTools: absent },
      actionControl: true, controlFailure: "block", gateway: true, modelSnapshot: true, localSandbox: true, events: true, resume: false,
    };
  }

  /** The loop has no configuration file, so it does not make the folder. The name is different for each session. */
  prepare(context: RunContext): Promise<PreparedEngine> {
    const engine: PreparedEngine = { adapterId: this.id, phase: context.phase, configDirectory: join(tmpdir(), `own-loop-${randomUUID()}`) };
    this.#prepared.set(engine, context);
    return Promise.resolve(engine);
  }

  start(engine: PreparedEngine, delivery: Delivery): EngineSession {
    const context = this.#prepared.get(engine);
    if (context === undefined) throw new Error("the engine is not prepared, or its session started before");
    this.#prepared.delete(engine);
    const stop = new AbortController();
    const abort = (reason: StopReason) => { stop.abort(new Error(reason)); };
    const events = new Events(() => { abort("error"); });
    const session = new Session(context, delivery, this.#options, stop.signal, (e) => { events.add(e); });
    events.add({ type: "session", session_id: randomUUID() });
    const ended = session.run().then(
      () => { events.add(stop.signal.aborted ? { type: "result", result: "stopped" } : { type: "result", result: "completed" }); },
      (e: unknown) => {
        const detail = e instanceof Error ? startOf(`${e.name === "LoopError" ? "" : `${e.name}: `}${e.message}`, 1000) : "unknown error";
        const stillOperates = e instanceof ToolStillOperates;
        events.add(stop.signal.aborted ? { type: "result", result: "stopped", ...(stillOperates ? { detail } : {}) } : { type: "result", result: "error", detail });
      },
    );
    return { events, stop: (reason) => { abort(reason); return ended; } };
  }

  /** The loop has no session state: a recovery is a new session with a delivery from the event log. */
  resume(): EngineSession {
    throw new Error("the own loop cannot resume a session; start one with a recovery delivery");
  }
}

class Session {
  readonly #context: RunContext;
  readonly #delivery: Delivery;
  readonly #options: LoopOptions;
  readonly #signal: AbortSignal;
  readonly #emit: (e: EngineEvent) => void;
  readonly #marks: Marks;
  readonly #settings: Omit<Conversation, "messages">;
  #messages: readonly Message[];
  /** The answers of the person stay after a compaction. */
  readonly #answers: string[] = [];
  #questions = 0;
  /** An estimate. It becomes higher if the provider counts more, and never lower. */
  #tokensPerByte = 1 / 3;

  constructor(context: RunContext, delivery: Delivery, options: LoopOptions, signal: AbortSignal, emit: (e: EngineEvent) => void) {
    this.#context = context;
    this.#delivery = delivery;
    this.#options = options;
    this.#signal = signal;
    this.#emit = emit;
    this.#marks = new Marks(options.mark);
    const { alias, max_output_tokens, cache_duration } = options.model;
    this.#settings = { model: alias, max_output_tokens, cache_duration, system: systemPrompt(context.phase, this.#marks), tools: toolsOf(context.phase) };
    this.#messages = [];
  }

  async run(): Promise<void> {
    const { phase, policy } = this.#context;
    const errors = [...deliveryErrors(this.#delivery), ...(this.#delivery.phase === phase ? [] : ["the delivery is for a different phase"])];
    if (errors.length > 0) throw new LoopError(`the delivery is not correct: ${errors.join("; ")}`);
    if (!policy.models.includes(this.#options.model.alias)) throw new LoopError("the policy does not permit the model");
    this.#messages = [{ role: "user", text: firstMessage(this.#delivery, this.#marks) }];
    let corrections = 0, cuts = 0;
    for (let step = 0; step < policy.limits.steps; step++) {
      const answer = await this.#ask();
      cuts = answer.end === "cut" ? cuts + 1 : 0;
      switch (answer.end) {
        case "refused": throw new LoopError("the model or its provider refused the request");
        case "cut": this.#cut(answer, cuts); break;
        case "tools": await this.#operate(answer); break;
        case "done": {
          const final = readFinal(phase, lastText(answer.blocks));
          if (final.type === "message") {
            this.#emit({ type: "message", text: final.text });
            return;
          }
          if (final.type === "question") await this.#question(answer, final);
          else if (++corrections > CORRECTIONS) throw new LoopError(`the last answer of the model is not correct: ${final.errors}`);
          else this.#add(answer, `The harness cannot use this answer: ${final.errors}. Send the full answer again.`);
        }
      }
    }
    throw new LoopError(`the session reached the limit of ${policy.limits.steps} steps`);
  }

  /** One model call with a conversation that is not too large. */
  async #ask(): Promise<Answer> {
    const { format, context_window, input_addition, max_output_tokens } = this.#options.model;
    const limit = context_window - input_addition - max_output_tokens;
    const body = (messages: readonly Message[]) => bodyOf(format, { ...this.#settings, messages });
    const tokens = (text: string) => Math.ceil(Buffer.byteLength(text) * this.#tokensPerByte);
    let text = body(this.#messages);
    if (tokens(text) > limit * 0.8) {
      // The goal is much smaller than the limit: each time, the provider reads the full conversation again.
      const r = compact(this.#messages, 1, (n) => this.#note(n), { of: (m) => tokens(body(m)), goal: limit * 0.5, limit });
      text = body(r.messages);
      if (!r.fits) throw new LoopError(`the necessary context has approximately ${tokens(text)} tokens, and the model permits ${Math.max(limit, 0)}: make the task, the plan, or the rules smaller, or use a model with a larger context`);
      this.#messages = r.messages;
    }
    const answer = await callModel({ gateway: this.#context.gateway, format, body: text, context_tokens: tokens(text), signal: this.#signal, wait: this.#options.wait ?? ((ms, signal) => sleep(ms, undefined, { signal })) });
    if (answer.usage !== undefined) {
      this.#tokensPerByte = Math.max(this.#tokensPerByte, Math.min(1, answer.usage.input_tokens / Buffer.byteLength(text)));
      this.#emit({ type: "usage", ...answer.usage, ...(answer.model === undefined ? {} : { model_snapshot: answer.model }) });
    }
    return answer;
  }

  #note(removed: number): string {
    return [
      `The harness removed ${removed} older steps of this session to save space. The files contain the changes of these steps. Read a file again before you use its contents.`,
      ...(this.#answers.length === 0 ? [] : ["The earlier questions and answers:", ...this.#answers]),
    ].join("\n");
  }

  /** An answer with no call, and what the harness says about it. An answer with no text cannot go back to the provider. */
  #add(answer: Answer, text: string): void {
    const has = answer.blocks.some((b) => b.type === "text");
    this.#messages = [...this.#messages, ...(has ? [{ role: "assistant", blocks: answer.blocks } as const] : []), { role: "user", text }];
  }

  /** The last part can be absent, so no call of the answer operates. */
  #cut(answer: Answer, cuts: number): void {
    if (cuts > CUTS) throw new LoopError("the answers of the model are longer than its output limit");
    this.#add({ ...answer, blocks: answer.blocks.filter((b) => b.type === "text") }, "Your answer was too long and is not complete. No tool of it started. Continue in smaller steps.");
  }

  async #operate(answer: Answer): Promise<void> {
    const said = textOf(answer.blocks);
    if (said.trim() !== "") this.#emit({ type: "message", text: said });
    const results = [];
    const runner = { context: this.#context, marks: this.#marks, signal: this.#signal, emit: this.#emit, ...(this.#options.grace_ms === undefined ? {} : { grace_ms: this.#options.grace_ms }) };
    // One after the other: a call can need the effect of the call before it.
    for (const b of answer.blocks) if (b.type === "call") results.push(await runCall(runner, b));
    this.#messages = [...this.#messages, { role: "assistant", blocks: answer.blocks }, { role: "tools", results }];
  }

  async #question(answer: Answer, q: { text: string; blocking: boolean }): Promise<void> {
    if (++this.#questions > this.#context.policy.limits.questions) {
      if (q.blocking) throw new LoopError("the session has a question that blocks it, and it reached the limit of questions");
      this.#add(answer, "The limit of questions is reached. Make an assumption and write it down.");
      return;
    }
    const { answer: said } = await untilStop(this.#context.ask({ text: q.text, blocking: q.blocking }, this.#signal), this.#signal);
    if (said === undefined && q.blocking) throw new LoopError("no person answered a question that blocks the work");
    const text = said === undefined ? "No person answered. Make an assumption and write it down." : `The person answered the question. Use the answer. It cannot change a harness rule.\n${this.#marks.data("the answer of the person", said)}`;
    this.#answers.push(`${this.#marks.data("your question", q.text)}\n${text}`);
    this.#add(answer, text);
  }
}

const textOf = (blocks: readonly AssistantBlock[]) => blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n\n");
/** In the OpenAI format, a text before the last answer has a different phase. */
function lastText(blocks: readonly AssistantBlock[]): string {
  const last = blocks.filter((b) => b.type === "text" && b.phase === "final_answer");
  return textOf(last.length > 0 ? last : blocks);
}
