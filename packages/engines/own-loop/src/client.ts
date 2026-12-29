// @req GW-1, GW-4, CTX-5
import { type IncomingMessage, request as send } from "node:http";
import { CONTEXT_TOKENS_HEADER, MODEL_PATHS, type ModelFormat, RUN_KEY_HEADERS } from "@harness/contracts";
import { startOf } from "./cut.ts";
import { anthropic } from "./formats/anthropic.ts";
import { fieldsOf, readAnswer } from "./formats/data.ts";
import { openai } from "./formats/openai.ts";
import { type Answer, BrokenAnswer, type Conversation, type FormatAdapter } from "./messages.ts";

export const FORMATS: Readonly<Record<ModelFormat, FormatAdapter>> = { "anthropic-messages": anthropic, "openai-responses": openai };
/** The version of the interface that the request has. The gateway permits it. */
const ANTHROPIC_VERSION = "2026-10-21";

/** The model gives no answer that the loop can use. */
export class ModelError extends Error {
  override readonly name = "ModelError";
}

export interface ModelCall {
  /** The gateway. The loop has no address and no key of a provider (GW-1). */
  readonly gateway: { readonly baseUrl: string; readonly runKey: string };
  readonly format: ModelFormat;
  readonly body: string;
  readonly context_tokens: number;
  readonly signal: AbortSignal;
  /** Between two calls. It rejects if the signal stops it. */
  readonly wait: (ms: number, signal: AbortSignal) => Promise<void>;
}

const RETRIES = 2;
const MAX_WAIT_S = 60;
const MAX_ERROR = 64 * 1024;
const short = (s: string) => (s.length > 500 ? `${startOf(s, 500)}…` : s);

/** No text of a request has one half of an emoji: a provider can refuse it, and the text would stay in the conversation. */
export const bodyOf = (format: ModelFormat, c: Conversation): string =>
  JSON.stringify(FORMATS[format].body(c), (_, v: unknown) => (typeof v === "string" ? v.toWellFormed() : v));

/** `node:http` follows no redirection and uses no proxy of the environment, so the run key goes only to the gateway. */
function open({ gateway, format, body, context_tokens, signal }: ModelCall): Promise<IncomingMessage> {
  const key = RUN_KEY_HEADERS[format];
  const headers = {
    "content-type": "application/json", accept: "text/event-stream", "content-length": Buffer.byteLength(body),
    [key]: key === "authorization" ? `Bearer ${gateway.runKey}` : gateway.runKey,
    ...(format === "anthropic-messages" ? { "anthropic-version": ANTHROPIC_VERSION } : {}),
    [CONTEXT_TOKENS_HEADER]: String(context_tokens),
  };
  return new Promise((done, fail) => {
    send(new URL(MODEL_PATHS[format], gateway.baseUrl), { method: "POST", headers, signal, agent: false }, done).on("error", fail).end(body);
  });
}

/** The text of an error answer. A part of it is sufficient. */
async function errorOf(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const c of response as AsyncIterable<Buffer>) {
      chunks.push(c);
      size += c.length;
      if (size > MAX_ERROR) break;
    }
    const { code, type, message } = fieldsOf(fieldsOf(JSON.parse(Buffer.concat(chunks).toString("utf8")))["error"]);
    return [code ?? type, message].filter((v) => typeof v === "string").join(": ");
  } catch {
    return "no text";
  }
}

type Attempt = { readonly answer: Answer } | { readonly error: string; readonly again: boolean; readonly after_s?: number };

async function attempt(call: ModelCall): Promise<Attempt> {
  let response: IncomingMessage;
  try {
    response = await open(call);
  } catch (e) {
    return { error: `no connection to the gateway: ${e instanceof Error ? e.message : String(e)}`, again: true };
  }
  const { statusCode: status = 0, headers } = response;
  if (status === 200) {
    try {
      return { answer: await readAnswer(response as AsyncIterable<Uint8Array>, FORMATS[call.format].reader()) };
    } catch (e) {
      if (!(e instanceof BrokenAnswer)) throw e;
      return { error: e.message, again: e.again };
    } finally {
      response.destroy();
    }
  }
  const error = `status ${status}: ${await errorOf(response)}`;
  response.destroy();
  const after = /^\d{1,6}$/.exec(headers["retry-after"] ?? "")?.[0];
  return {
    error, again: headers["x-should-retry"] !== "false" && (status === 408 || status === 429 || status >= 500),
    ...(after === undefined ? {} : { after_s: Number(after) }),
  };
}

/**
 * Sends one conversation. Each repetition is a new call, with its own reservation in the gateway, so there are only two.
 * If the gateway refuses the call, there is none (GW-3). An answer that is not complete never comes out of this function.
 */
export async function callModel(call: ModelCall): Promise<Answer> {
  for (let n = 0; ; n++) {
    call.signal.throwIfAborted();
    const r = await attempt(call);
    call.signal.throwIfAborted();
    if ("answer" in r) return r.answer;
    if (!r.again || n >= RETRIES || (r.after_s ?? 0) > MAX_WAIT_S) throw new ModelError(short(r.error));
    await call.wait((r.after_s ?? 4 ** n) * 1000, call.signal);
  }
}
