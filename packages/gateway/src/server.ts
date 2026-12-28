// @req GW-1, GW-2, GW-3, GW-5, GW-7, GW-8, GW-9, GW-11, CTX-5
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type BudgetEvent, type CallEnd, CONTEXT_TOKENS_HEADER, type GatewayConfig, type GatewayPort, MODEL_PATHS, type ModelFormat, RUN_KEY_HEADERS, type ServerTool,
} from "@harness/contracts";
import { CallRefused } from "./errors.ts";
import { SendError, send } from "./provider.ts";
import { type CheckedRequest, bodyOf, bytesOf, checkRequest } from "./request/check.ts";
import type { InputLimit } from "./request/input-limit.ts";
import { UsageReader } from "./usage.ts";

const MAX_REQUEST = 32 * 1024 * 1024;
const MAX_ERROR = 64 * 1024;
/** The first event of a stream can contain the full request. */
const MAX_HELD = 2 * MAX_REQUEST;
/** The stream of the two versions has the same form. A different version can have a different one. */
const ANTHROPIC_VERSIONS = ["2026-10-21", "2023-06-01"] as const;

export interface OpenRun { readonly run_id: string; readonly server_tools: readonly ServerTool[]; readonly input: InputLimit }
type ModelCall = Extract<BudgetEvent, { type: "model.call" }>["payload"];

/** What the server needs from the gateway. */
export interface CallServices {
  readonly config: GatewayConfig;
  readonly ledger: Pick<GatewayPort, "reserve" | "beginSend" | "close">;
  readonly runOfKey: (key: string) => OpenRun | undefined;
  readonly credential: (name: string) => string;
  /** The provider used a different model. No run can use the alias after this, also if the reservation has its end (GW-8). */
  readonly blockModel: (reservationId: string) => void;
  readonly recordCall: (runId: string, call: ModelCall) => Promise<void>;
  /** The log of the process. It gets no content of a call and no key. */
  readonly note: (text: string) => void;
  readonly idle_ms: number;
}

interface Outcome { readonly end: CallEnd; readonly result: ModelCall["result"]; readonly model?: string }
interface Sending {
  readonly services: CallServices;
  readonly request: CheckedRequest;
  readonly bytes: Buffer;
  readonly key: string;
  readonly version: string;
  readonly response: ServerResponse;
  readonly signal: AbortSignal;
  /** Writes the end into the ledger and the log. Only after this does the client get the end of the answer. */
  readonly settle: (outcome: Outcome) => Promise<void>;
  readonly blockModel: () => void;
}

/** The body has the form of both formats. A refusal of the gateway says that the engine must not send the call again (GW-3). */
const NOT_AGAIN = { "x-should-retry": "false" } as const;

function answerError(response: ServerResponse, status: number, code: string, message: string, headers: Readonly<Record<string, string>>): void {
  if (response.headersSent || response.destroyed) {
    response.destroy();
    return;
  }
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify({ type: "error", error: { type: code, code, message } }));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  if (request.headers["content-encoding"] !== undefined) throw new CallRefused("invalid-request", "a compressed request is not permitted");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of request as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > MAX_REQUEST) throw new CallRefused("invalid-request", "the request is too large");
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new CallRefused("invalid-request", "the request is not JSON");
  }
}

const header = (request: IncomingMessage, name: string): string | undefined => {
  const v = request.headers[name];
  return typeof v === "string" ? v : undefined;
};

function runKeyOf(request: IncomingMessage, format: ModelFormat): string | undefined {
  const value = header(request, RUN_KEY_HEADERS[format]);
  return format === "openai-responses" ? /^Bearer (\S+)$/.exec(value ?? "")?.[1] : value;
}

function readHeaders(request: IncomingMessage): { version: string; context?: number } {
  // A test function of a provider can change the price, the model, or the form of the stream.
  for (const name of ["anthropic-beta", "openai-beta"]) if (request.headers[name] !== undefined) throw new CallRefused("invalid-request", `the header ${name} is not permitted`);
  const version = header(request, "anthropic-version") ?? ANTHROPIC_VERSIONS[0];
  if (!(ANTHROPIC_VERSIONS as readonly string[]).includes(version)) throw new CallRefused("invalid-request", `the header anthropic-version must be ${ANTHROPIC_VERSIONS.join(" or ")}`);
  const context = request.headers[CONTEXT_TOKENS_HEADER];
  if (context === undefined) return { version };
  if (typeof context !== "string" || !/^\d{1,15}$/.test(context)) throw new CallRefused("invalid-request", `the header ${CONTEXT_TOKENS_HEADER} must be a decimal number`);
  return { version, context: Number(context) };
}

/** One HTTP request of an engine. Each error before `beginSend` means that the provider received nothing. */
export async function handleCall(services: CallServices, request: IncomingMessage, response: ServerResponse, signal: AbortSignal): Promise<void> {
  try {
    await modelCall(services, request, response, signal);
  } catch (e) {
    if (e instanceof CallRefused) {
      answerError(response, e.status, e.code, e.message, NOT_AGAIN);
      return;
    }
    // The cause can contain a path or a value, so the client gets only a fixed text.
    services.note(`a model call failed in the gateway: ${e instanceof Error ? `${e.name}: ${e.message}` : "unknown error"}`);
    answerError(response, 500, "gateway-error", "the gateway failed", NOT_AGAIN);
  }
}

async function modelCall(services: CallServices, incoming: IncomingMessage, response: ServerResponse, signal: AbortSignal): Promise<void> {
  const { config, ledger } = services;
  const format = (Object.keys(MODEL_PATHS) as ModelFormat[]).find((f) => MODEL_PATHS[f] === incoming.url);
  if (incoming.method !== "POST" || format === undefined) {
    answerError(response, 404, "not-found", "the gateway has only POST on the two model paths", NOT_AGAIN);
    return;
  }
  const runKey = runKeyOf(incoming, format);
  const run = runKey === undefined ? undefined : services.runOfKey(runKey);
  if (run === undefined) throw new CallRefused("run-key", "the run key is not valid");

  const { version, context } = readHeaders(incoming);
  const first = checkRequest(config.models, format, await readBody(incoming), run.server_tools);
  const { model_alias, max_output_tokens, body } = first;
  // The hook can change each part, so its result gets the same check. The cost is the one of the changed request.
  const request = checkRequest(config.models, format, bodyOf(await config.redact({ model_alias, max_output_tokens, body }), format), run.server_tools);
  const bytes = bytesOf(request);
  let key: string;
  try {
    key = services.credential(request.alias.credential);
  } catch (e) {
    services.note(`a provider key cannot be used: ${e instanceof Error ? e.message : "unknown error"}`);
    throw new CallRefused("no-credential", "the gateway has no key for the provider of this alias");
  }
  const max_input_tokens = run.input.of(request, bytes.length);

  const call_id = `call-${randomUUID()}`;
  const reserved = await ledger.reserve({ run_id: run.run_id, call_id, model_alias: request.model_alias, max_input_tokens, max_output_tokens: request.max_output_tokens });
  if (!reserved.ok) throw new CallRefused(reserved.reason, `the gateway refused the call: ${reserved.reason}`);
  const { reservation_id, price_list_version } = reserved.event;

  const settle = async ({ end, result, model }: Outcome): Promise<void> => {
    const closed = await ledger.close(reservation_id, end);
    if (!closed.ok) {
      // For example `harness stop`. The first end stays, because the record of the run can be complete.
      services.note(`the reservation ${reservation_id} had an end before its call ended; the later result ${result} is not in the event log`);
      throw new CallRefused("unknown-reservation", "the run stopped during the call");
    }
    if (end.type === "used") run.input.record(request, end.use);
    await services.recordCall(run.run_id, {
      call_id, reservation_id, model_alias: request.model_alias, result, price_list_version, max_input_tokens, max_output_tokens: request.max_output_tokens,
      ...(model === undefined ? {} : { model_snapshot: model }), ...(end.type === "used" ? { usage: end.use } : {}), ...(context === undefined ? {} : { supplied_context_tokens: context }),
    });
  };
  if (signal.aborted) {
    await settle({ end: { type: "no-work" }, result: "interrupted" });
    throw new CallRefused("stopped", "the call stopped before it was sent");
  }
  if (!(await ledger.beginSend(reservation_id))) throw new CallRefused("unknown-reservation", "the run stopped before the call was sent");
  await sendAndSettle({ services, request, bytes, key, version, response, signal, settle, blockModel: () => { services.blockModel(reservation_id); } });
}

async function sendAndSettle(s: Sending): Promise<void> {
  const { request: { alias }, response, settle } = s;
  let answer: IncomingMessage;
  try {
    answer = await send({
      url: `${alias.base_url.replace(/\/+$/, "")}${MODEL_PATHS[alias.format]}`, body: s.bytes, signal: s.signal, idle_ms: s.services.idle_ms,
      headers: {
        "content-type": "application/json", accept: "text/event-stream",
        ...(alias.format === "anthropic-messages" ? { "x-api-key": s.key, "anthropic-version": s.version } : { authorization: `Bearer ${s.key}` }),
      },
    });
  } catch (e) {
    const sent = !(e instanceof SendError) || e.sent;
    await settle({ end: { type: sent ? "unknown" : "no-work" }, result: sent ? "interrupted" : "failed" });
    answerError(response, 502, "provider-connection", sent ? "the connection to the provider was lost" : "there is no connection to the provider", {});
    return;
  }
  const status = answer.statusCode ?? 0;
  if (status >= 200 && status < 300) await relayStream(s, answer);
  else await relayError(s, answer, status);
}

async function relayError({ response, key, settle }: Sending, answer: IncomingMessage, status: number): Promise<void> {
  // A 4xx is a refusal before work. A time limit (408), a redirection, and a 5xx do not show this.
  const refused = status >= 400 && status < 500 && status !== 408;
  const text = await readError(answer);
  await settle({ end: { type: refused ? "no-work" : "unknown" }, result: "failed" });
  const own = `the provider answered with the status ${status}`;
  // An answer about the key can show a part of it.
  const message = status === 401 || status === 403 ? own : (text?.replaceAll(key, "[provider key]") ?? own);
  // The engine decides if it tries again. A second call has its own reservation.
  const wait = header(answer, "retry-after");
  const headers = wait !== undefined && /^\d{1,6}$/.test(wait) ? { "retry-after": wait } : {};
  answerError(response, status >= 400 ? status : 502, "provider-error", message, headers);
}

/** The message of a provider error, or undefined if it has a different form. */
async function readError(answer: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const c of answer as AsyncIterable<Buffer>) {
      size += c.length;
      if (size > MAX_ERROR) return undefined;
      chunks.push(c);
    }
    const { error } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: { message?: unknown } };
    return typeof error?.message === "string" ? error.message : undefined;
  } catch {
    return undefined;
  } finally {
    answer.destroy();
  }
}

/**
 * The engine gets no byte before the provider reported the correct model, and nothing after it reported a different one.
 * The gateway then reads the stream only for the use.
 */
async function relayStream({ request: { alias }, response, signal, settle, blockModel }: Sending, answer: IncomingMessage): Promise<void> {
  const reader = new UsageReader(alias.format);
  const held: Buffer[] = [];
  let size = 0;
  let last: Buffer | undefined;
  let blocked = false;
  /** Immediately, and separate from the money: the use can stay unknown, and the reservation can have its end. */
  const examineModel = (): string | undefined => {
    const model = reader.model(alias.snapshot);
    if (!blocked && model !== undefined && model !== alias.snapshot) {
      blockModel();
      blocked = true;
    }
    return model;
  };
  try {
    response.writeHead(200, { "content-type": answer.headers["content-type"] ?? "text/event-stream", "cache-control": "no-store" });
    response.flushHeaders();
    for await (const chunk of answer as AsyncIterable<Buffer>) {
      reader.push(chunk);
      const model = examineModel();
      if (reader.state === "complete" || reader.state === "error") {
        last = chunk;
        break;
      }
      // After this, a different model would not be seen.
      if (reader.state === "unreadable") break;
      if (model !== undefined && model !== alias.snapshot) continue;
      if (model === undefined) {
        held.push(chunk);
        size += chunk.length;
        if (size > MAX_HELD) break;
      } else if (!response.write(Buffer.concat([...held.splice(0), chunk]))) await once(response, "drain", { signal });
    }
  } catch {
    // A lost connection, a time limit, or a client that stopped. Without the end event, the use is not known.
  }
  answer.destroy();
  // Again, if the ledger failed in the loop: a second failure must not be silent.
  const model = examineModel();
  const known = model === undefined ? {} : { model };
  if (last === undefined) {
    await settle({ end: { type: "unknown" }, result: "interrupted", ...known });
    // The client must not see a normal end.
    response.destroy();
    return;
  }
  const use = reader.use();
  const end: CallEnd = use === undefined || model === undefined ? { type: "unknown" } : { type: "used", use, reported_model: model };
  await settle({ end, result: reader.state === "error" ? "failed" : "completed", ...known });
  // An answer of a different model, or of a model that is not known, is not for this run (GW-8).
  if (model === alias.snapshot) response.end(Buffer.concat([...held, last]));
  else response.destroy();
}
