import {
  type Action, type EngineAdapter, type EngineEvent, type EngineSession, type PreparedEngine, type RunContext,
} from "../../src/index.ts";
import { FULL_CAPABILITIES } from "../engine-samples.ts";
import type { EngineSubject } from "../suites/engine.ts";
import { makeAction } from "../suites/control-plane.ts";

/** One step of the script. A real engine makes the same steps from the answers of a model. */
export type EngineStep =
  | { readonly type: "message"; readonly text: string }
  | { readonly type: "read" | "write"; readonly path: string; readonly content?: string }
  | { readonly type: "bash"; readonly command: string }
  | { readonly type: "ask"; readonly text: string; readonly blocking: boolean }
  /** Waits until the session is stopped. */
  | { readonly type: "wait" }
  | { readonly type: "fail"; readonly detail: string };

const actionOf = (step: Extract<EngineStep, { type: "read" | "write" | "bash" }>): Action =>
  step.type === "bash" ? makeAction("shell.exec", step.command) : makeAction(step.type === "read" ? "fs.read" : "fs.write", step.path);

/** Calls no model. It follows its script, asks the gate before each tool, and gives the events of the contract. */
export class FakeEngine implements EngineAdapter {
  readonly id = "fake-engine";
  readonly #script: readonly EngineStep[];
  readonly #prepared = new Map<PreparedEngine, RunContext>();
  #next = 1;

  constructor(script: readonly EngineStep[]) {
    this.#script = script;
  }

  capabilities() {
    return FULL_CAPABILITIES;
  }

  prepare(context: RunContext): Promise<PreparedEngine> {
    const engine = { adapterId: this.id, phase: context.phase, configDirectory: `/fake/config-${this.#next++}` };
    this.#prepared.set(engine, context);
    return Promise.resolve(engine);
  }

  start(engine: PreparedEngine): EngineSession {
    return this.#session(engine, `session-${this.#next++}`);
  }

  resume(engine: PreparedEngine, sessionId: string): EngineSession {
    return this.#session(engine, sessionId);
  }

  #session(engine: PreparedEngine, session_id: string): EngineSession {
    const context = this.#prepared.get(engine);
    if (context === undefined) throw new Error("the engine is not prepared");
    const stop = new AbortController();
    return { events: this.#events(context, session_id, stop.signal), stop: () => { stop.abort(); return Promise.resolve(); } };
  }

  async *#events(context: RunContext, session_id: string, signal: AbortSignal): AsyncGenerator<EngineEvent> {
    yield { type: "session", session_id };
    for (const step of this.#script) {
      if (signal.aborted) break;
      if (step.type === "fail") {
        yield { type: "result", result: "error", detail: step.detail };
        return;
      }
      if (step.type === "message") yield step;
      else if (step.type === "wait") await stopped(signal);
      else if (step.type === "ask") {
        const { answer } = await context.ask({ text: step.text, blocking: step.blocking }, signal);
        yield { type: "message", text: answer ?? "no answer" };
      } else yield await this.#tool(context, step, signal);
    }
    yield { type: "result", result: signal.aborted ? "stopped" : "completed" };
  }

  async #tool({ gate, tools }: RunContext, step: Extract<EngineStep, { type: "read" | "write" | "bash" }>, signal: AbortSignal): Promise<EngineEvent> {
    const action = actionOf(step);
    const event = (ok: boolean): EngineEvent => ({ type: "action", digest: action.digest, result: ok ? "completed" : "failed", duration_ms: 0 });
    // An error of the gate is not a permission.
    const decision = await gate(action).then((d) => d.decision, () => "deny" as const);
    if (decision !== "allow" || signal.aborted) return event(false);
    if (step.type === "bash") return event((await tools.bash({ command: step.command, timeout_ms: 1000 }, signal)).ok);
    const { path } = step;
    return event((step.type === "read" ? await tools.read({ path }, signal) : await tools.write({ path, content: step.content ?? "" }, signal)).ok);
  }
}

const stopped = (signal: AbortSignal) =>
  new Promise<void>((done) => { if (signal.aborted) done(); else signal.addEventListener("abort", () => { done(); }, { once: true }); });

/** The scripts that `engineSuite` needs. */
export function makeFakeEngine(): EngineSubject {
  return {
    engine: (task) => new FakeEngine({
      write: [{ type: "message", text: "I write." }, { type: "write", path: "src/a.ts", content: "new" }] as const,
      ask: [{ type: "ask", text: "Round up?", blocking: false }] as const,
      wait: [{ type: "wait" }, { type: "write", path: "src/late.ts", content: "late" }] as const,
      fail: [{ type: "fail", detail: "the model did not answer" }] as const,
    }[task]),
  };
}
