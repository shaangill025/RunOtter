import { once } from "node:events";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { type ModelFormat, type ModelReply, streamEvents } from "./streams.ts";

export const PROVIDER_PATHS: Readonly<Record<ModelFormat, string>> = { "anthropic-messages": "/v1/messages", "openai-responses": "/v1/responses" };

export interface ProviderStep {
  readonly format: ModelFormat;
  readonly answer:
    | {
      readonly type: "stream";
      readonly reply: ModelReply;
      /** Closes the connection after this number of bytes. */
      readonly stop_at_byte?: number;
      /** The size of each packet in bytes. The default is one packet for the full stream. */
      readonly packet_bytes?: number;
      /** The time before each packet. */
      readonly delay_ms?: number;
      /** Sends the event at this position two times. */
      readonly repeat_event?: number;
    }
    | { readonly type: "status"; readonly status: number; readonly message?: string }
    /** Closes the connection with no answer. */
    | { readonly type: "disconnect" };
}

export interface ReceivedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  /** The exact bytes. */
  readonly body: Uint8Array;
}

/** A model provider on `127.0.0.1` that follows a script: one step for each request. It calls no model. */
export class ScriptedProvider {
  readonly requests: ReceivedRequest[] = [];
  readonly #script: ProviderStep[];
  readonly #errors: string[] = [];
  readonly #server = createServer((request, response) => {
    this.#handle(request, response).catch((e: unknown) => { this.#errors.push(String(e)); response.destroy(); });
  });

  constructor(script: readonly ProviderStep[]) {
    this.#script = [...script];
  }

  async start(): Promise<{ base_url: string }> {
    this.#server.listen(0, "127.0.0.1");
    await once(this.#server, "listening");
    return { base_url: `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}` };
  }

  /** Fails if a request was not expected, or if a step of the script did not occur. */
  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((done) => { this.#server.close(done); });
    if (this.#script.length > 0) this.#errors.push(`${this.#script.length} steps of the script did not occur`);
    if (this.#errors.length > 0) throw new Error(this.#errors.join("\n"));
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of request) chunks.push(c as Buffer);
    const { method = "", url: path = "", headers } = request;
    this.requests.push({ method, path, headers, body: new Uint8Array(Buffer.concat(chunks)) });
    const step = this.#script[0];
    if (step === undefined || method !== "POST" || path !== PROVIDER_PATHS[step.format]) {
      this.#errors.push(`unexpected request: ${method} ${path}`);
      response.writeHead(500).end();
      return;
    }
    this.#script.shift();
    const { answer } = step;
    if (answer.type === "disconnect") {
      response.destroy();
      return;
    }
    if (answer.type === "status") {
      const error = { type: "sample_error", message: answer.message ?? `status ${answer.status}` };
      response.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error }));
      return;
    }
    const events = streamEvents(step.format, answer.reply).flatMap((e, i) => (i === answer.repeat_event ? [e, e] : [e]));
    const all = Buffer.from(events.join(""));
    const bytes = all.subarray(0, answer.stop_at_byte ?? all.length);
    const size = answer.packet_bytes ?? Math.max(bytes.length, 1);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.flushHeaders();
    for (let i = 0; i < bytes.length && !response.destroyed; i += size) {
      if (answer.delay_ms !== undefined) await wait(answer.delay_ms);
      await new Promise((done) => { response.write(bytes.subarray(i, i + size), done); });
    }
    if (bytes.length < all.length) response.destroy();
    else response.end();
  }
}
