// @req SBX-1, SBX-7, VER-12
import { type ClientRequest, type IncomingMessage, Agent, request } from "node:http";
import { type Socket, connect } from "node:net";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** The volume with a path inside it needs API 1.45. A network with no gateway needs Docker 28, which has 1.48. */
const API = "/v1.48";
const REQUEST_MS = 60_000;

export class DockerError extends Error {
  override readonly name = "DockerError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(`Docker: ${message} (${status})`);
    this.status = status;
  }
}
export const hasStatus = (e: unknown, ...codes: number[]): boolean => e instanceof DockerError && codes.includes(e.status);

export interface Call {
  readonly query?: Readonly<Record<string, string | number | boolean>>;
  readonly body?: unknown;
  /** A body that is a tar archive. */
  readonly tar?: Readable;
  readonly signal?: AbortSignal;
  /** 0: no limit. */
  readonly timeout_ms?: number;
}

async function readAll(r: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of r) parts.push(c as Buffer);
  return Buffer.concat(parts);
}

/** The Docker Engine API on the local socket (I2). The daemon reports each exit code, and no text of a command line tool can be confused with it. */
export class DockerEngine {
  readonly #socket: string;
  readonly #agent = new Agent({ keepAlive: true, maxSockets: 32 });

  constructor(socketPath = "/var/run/docker.sock") {
    this.#socket = socketPath;
  }

  #start(method: string, path: string, { query = {}, body, tar, signal, timeout_ms = REQUEST_MS }: Call): { req: ClientRequest; response: Promise<IncomingMessage> } {
    const search = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
    const req = request({
      socketPath: this.#socket, agent: this.#agent, method, path: `${API}${path}${search === "" ? "" : `?${search}`}`, ...(signal && { signal }),
      headers: tar ? { "content-type": "application/x-tar" } : body === undefined ? {} : { "content-type": "application/json" },
    });
    if (timeout_ms > 0) req.setTimeout(timeout_ms, () => req.destroy(new Error(`Docker gave no answer in ${timeout_ms} ms: ${method} ${path}`)));
    const response = new Promise<IncomingMessage>((done, fail) => {
      req.on("response", done);
      req.on("error", fail);
    });
    // The caller waits for the answer later, also if the source of the archive fails first.
    response.catch(() => undefined);
    return { req, response };
  }

  /** The answer with its stream. The caller must read it or destroy it. */
  async open(method: string, path: string, call: Call = {}): Promise<IncomingMessage> {
    const { req, response } = this.#start(method, path, call);
    if (call.tar) {
      try {
        await pipeline(call.tar, req);
      } catch (e) {
        // The daemon can answer and close before it read the full archive. Its answer has the cause.
        if (call.tar.errored === null || call.tar.errored === e && !isConnectionEnd(e)) throw e;
      }
    } else req.end(call.body === undefined ? undefined : JSON.stringify(call.body));
    const r = await response;
    if ((r.statusCode ?? 0) >= 400) {
      const text = (await readAll(r)).toString("utf8");
      let message = text;
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? text;
      } catch {
        // The text itself is the message.
      }
      throw new DockerError(r.statusCode ?? 0, `${method} ${path}: ${message.trim()}`);
    }
    return r;
  }

  async json<T>(method: string, path: string, call: Call = {}): Promise<T> {
    const text = (await readAll(await this.open(method, path, call))).toString("utf8");
    return (text === "" ? undefined : JSON.parse(text)) as T;
  }

  /** True if the object existed. An object that is absent is a satisfactory result of a removal. */
  async delete(path: string, query: Call["query"] = {}): Promise<boolean> {
    for (let n = 0; ; n++) {
      try {
        await this.json("DELETE", path, { query });
        return true;
      } catch (e) {
        if (hasStatus(e, 404)) return false;
        // 409 and 500: a different removal operates, or a container still leaves the network or the volume.
        if (!hasStatus(e, 409, 500) || n >= 50) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }

  /** A connection in the two directions, for `attach` and for a command. The end of the input can be sent alone. */
  hijack(path: string, { query = {}, body }: Call = {}): Promise<Socket> {
    return new Promise((done, fail) => {
      const search = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
      const text = body === undefined ? "" : JSON.stringify(body);
      const req = request({
        socketPath: this.#socket, method: "POST", path: `${API}${path}${search === "" ? "" : `?${search}`}`, agent: false,
        createConnection: () => connect({ path: this.#socket, allowHalfOpen: true }),
        headers: { connection: "Upgrade", upgrade: "tcp", "content-type": "application/json", "content-length": Buffer.byteLength(text) },
      });
      req.setTimeout(REQUEST_MS, () => req.destroy(new Error(`Docker gave no answer in ${REQUEST_MS} ms: ${path}`)));
      req.on("upgrade", (_r, socket: Socket, head) => {
        socket.setTimeout(0);
        if (head.length > 0) socket.unshift(head);
        done(socket);
      });
      req.on("response", (r) => {
        void readAll(r).then((b) => { fail(new DockerError(r.statusCode ?? 0, `POST ${path}: ${b.toString("utf8").trim()}`)); }, fail);
      });
      req.on("error", fail);
      req.end(text);
    });
  }
}

function isConnectionEnd(e: unknown): boolean {
  return e instanceof Error && "code" in e && (e.code === "EPIPE" || e.code === "ECONNRESET" || e.code === "ERR_STREAM_PREMATURE_CLOSE");
}

/** Separates the standard output (1) and the standard error (2) of a stream with no terminal. */
export class Demultiplexer {
  #rest = Buffer.alloc(0);
  #left = 0;
  #stream = 1;
  readonly #give: (stream: number, part: Buffer) => void;

  constructor(give: (stream: number, part: Buffer) => void) {
    this.#give = give;
  }

  add(chunk: Buffer | string): void {
    const added = typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk;
    let b = this.#rest.length === 0 ? added : Buffer.concat([this.#rest, added]);
    for (;;) {
      if (this.#left > 0) {
        if (b.length === 0) break;
        const part = b.subarray(0, this.#left);
        this.#give(this.#stream, part);
        this.#left -= part.length;
        b = b.subarray(part.length);
      } else {
        if (b.length < 8) break;
        this.#stream = b.readUInt8(0);
        this.#left = b.readUInt32BE(4);
        b = b.subarray(8);
      }
    }
    this.#rest = Buffer.from(b);
  }
}
