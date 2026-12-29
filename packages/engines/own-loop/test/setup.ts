import { type ModelFormat, RUN_KEY_HEADERS, type RunContext } from "@harness/contracts";
import { type ModelReply, type ProviderStep, type ReplyPart, SAMPLE_MODELS, ScriptedProvider, makeDelivery, makeRunContext } from "@harness/contracts/testing";
import type { Delivery, EngineEvent } from "@harness/contracts";
import { type LoopModel, type LoopOptions, OwnLoop } from "@harness/engine-own-loop";
import { onTestFinished } from "vitest";
import { Marks } from "../src/marks.ts";

export const FORMATS = Object.keys(RUN_KEY_HEADERS) as ModelFormat[];
export const MARK = "test-mark";
export const USE = { fresh: 7, "cache-write": 3, "cache-read": 5, output: 4 } as const;

export function modelOf(format: ModelFormat, over: Partial<LoopModel> = {}): LoopModel {
  const found = Object.entries(SAMPLE_MODELS.aliases).find(([, a]) => a.format === format);
  if (found === undefined) throw new Error(`no sample model for ${format}`);
  // The policy of the samples permits only this alias.
  return { ...found[1], alias: "default", ...over };
}

export const tool = (name: string, input: unknown): ReplyPart => ({ type: "tool", name, input });
export const say = (text: string): ReplyPart => ({ type: "text", text });
export const write = (path: string, content = "new") => tool("write", { path, content });
export const step = (format: ModelFormat, parts: readonly ReplyPart[], over: Partial<ModelReply> = {}, more: object = {}): ProviderStep =>
  ({ format, answer: { type: "stream", reply: { model: "sample", parts, use: USE, ...over }, ...more } });

export interface Sent { readonly headers: Readonly<Record<string, unknown>>; readonly text: string; readonly body: Record<string, unknown> }
export interface Outcome { readonly events: EngineEvent[]; readonly sent: Sent[]; readonly waits: number[] }
export interface Input { readonly context?: Partial<RunContext>; readonly delivery?: Partial<Delivery>; readonly model?: Partial<LoopModel>; readonly options?: Partial<LoopOptions> }

export async function provider(script: readonly ProviderStep[]): Promise<{ baseUrl: string; server: ScriptedProvider }> {
  const server = new ScriptedProvider(script);
  const { base_url: baseUrl } = await server.start();
  onTestFinished(() => server.stop());
  return { baseUrl, server };
}
export const sentTo = (server: ScriptedProvider): Sent[] => server.requests.map((r) => {
  const text = Buffer.from(r.body).toString("utf8");
  return { headers: r.headers, text, body: JSON.parse(text) as Record<string, unknown> };
});

/** One session against a script. `onEvent` can stop it. */
export async function play(format: ModelFormat, script: readonly ProviderStep[], input: Input = {}, onEvent?: (e: EngineEvent, stop: () => void) => void): Promise<Outcome> {
  const { baseUrl, server } = await provider(script);
  const waits: number[] = [];
  const loop = new OwnLoop({ model: modelOf(format, input.model), marks: () => new Marks(MARK), wait: (ms) => { waits.push(ms); return Promise.resolve(); }, ...input.options });
  const context = makeRunContext({ gateway: { baseUrl, runKey: "test-run" }, ...input.context });
  const session = loop.start(await loop.prepare(context), makeDelivery(input.delivery));
  const events: EngineEvent[] = [];
  for await (const e of session.events) {
    events.push(e);
    onEvent?.(e, () => { void session.stop("stop-command"); });
  }
  return { events, sent: sentTo(server), waits };
}
export const resultOf = (o: Outcome) => { const e = o.events.at(-1); return e?.type === "result" ? e : undefined; };
export const messagesOf = (o: Outcome) => o.events.flatMap((e) => (e.type === "message" ? [e.text] : []));
export const actionsOf = (o: Outcome) => o.events.flatMap((e) => (e.type === "action" ? [e.result] : []));
