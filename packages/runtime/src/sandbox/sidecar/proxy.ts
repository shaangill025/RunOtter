// @req SBX-3, SBX-6, POL-17, VER-3
import { type IncomingMessage, type Server, createServer } from "node:http";
import type { Duplex } from "node:stream";
import { isPublicAddress } from "./addresses.ts";
import { MAX_HELLO_BYTES, readClientHello } from "./client-hello.ts";

export type RefusalCause =
  | "method" | "form" | "port" | "not-permitted" | "git-service" | "no-address" | "address" | "too-many-connections" | "byte-limit"
  | "not-tls" | "no-server-name" | "hidden-server-name" | "other-server-name";
export interface ConnectionRecord {
  readonly host: string;
  readonly decision: "permitted" | "refused";
  /** For `permitted`: only if the connection did not end normally. */
  readonly cause?: RefusalCause | "removed" | "no-connection" | "time-limit";
  readonly bytes_up: number;
  readonly bytes_down: number;
}

export interface ProxyParts {
  /** The hosts that the policy names. They can only become fewer. */
  readonly hosts: readonly string[];
  /** The shared function of the contracts. The program of the container always gives it. A test shows what occurs without it. */
  readonly isGitService: (host: string) => boolean;
  readonly lookup: (host: string) => Promise<readonly string[]>;
  readonly connect: (address: string, port: number) => Duplex;
  readonly report: (record: ConnectionRecord) => void;
  readonly limits?: Partial<ProxyLimits>;
}
export interface ProxyLimits {
  readonly connections: number;
  /** For the client hello, for the name service, and for the connection to the host. */
  readonly start_ms: number;
  readonly idle_ms: number;
  readonly life_ms: number;
  /** For all connections together, in the two directions. */
  readonly bytes: number;
}
export const PROXY_LIMITS: ProxyLimits = { connections: 64, start_ms: 10_000, idle_ms: 120_000, life_ms: 3_600_000, bytes: 4 * 1024 ** 3 };

/** A full name with small letters and two or more parts: no address, no pattern, and no dot at the end. */
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const STATUS: Partial<Record<RefusalCause, string>> = { method: "405 Method Not Allowed", form: "400 Bad Request", "too-many-connections": "503 Service Unavailable" };
/** The name comes from the container, so the record contains only a short and visible form. */
const forRecord = (text: string) => text.slice(0, 253).replace(/[^\x21-\x7e]/g, "?");

/**
 * The only way out of the container. It accepts `CONNECT <host>:443` for an exact name of the list, resolves the name
 * itself, and connects to the address that it examined. It does not read the content, so a permitted host can receive
 * data. It cannot separate two accounts of one host.
 */
export class Proxy {
  readonly server: Server;
  readonly #parts: ProxyParts;
  readonly #limits: ProxyLimits;
  #hosts: ReadonlySet<string>;
  readonly #open = new Map<() => void, string>();
  #active = 0;
  #bytes = 0;

  constructor(parts: ProxyParts) {
    this.#parts = parts;
    this.#limits = { ...PROXY_LIMITS, ...parts.limits };
    this.#hosts = new Set(parts.hosts);
    this.server = createServer({ maxHeaderSize: 8192, headersTimeout: this.#limits.start_ms, requestTimeout: this.#limits.start_ms }, (req, res) => {
      this.#record(req.headers.host ?? "", "method");
      res.writeHead(405, { connection: "close" }).end();
      req.destroy();
    });
    // The sockets of all clients, also of the ones that send nothing.
    this.server.maxConnections = this.#limits.connections * 2;
    this.server.on("connect", (req, socket, head) => {
      this.#active++;
      socket.once("close", () => { this.#active--; });
      void this.#connect(req, socket, head).catch(() => socket.destroy());
    });
    this.server.on("clientError", (_e, socket) => { socket.destroy(); });
  }

  /** A name that is not in the list of now is ignored, so the list cannot become larger. Connections to the other hosts close. */
  setHosts(hosts: readonly string[]): void {
    this.#hosts = new Set(hosts.filter((h) => this.#hosts.has(h)));
    for (const [close, host] of this.#open) if (!this.#hosts.has(host)) close();
  }

  #record(host: string, cause: RefusalCause): void {
    this.#parts.report({ host: forRecord(host), decision: "refused", cause, bytes_up: 0, bytes_down: 0 });
  }

  #refusal(target: string, host: string, port: string | undefined): RefusalCause | undefined {
    if (this.#active > this.#limits.connections) return "too-many-connections";
    if (this.#bytes >= this.#limits.bytes) return "byte-limit";
    if (target.split(":").length !== 2 || !HOST.test(host)) return "form";
    if (port !== "443") return "port";
    if (this.#parts.isGitService(host)) return "git-service";
    return this.#hosts.has(host) ? undefined : "not-permitted";
  }

  async #connect(req: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    client.on("error", () => client.destroy());
    const target = req.url ?? "", [host = "", port] = target.split(":");
    const refuse = (cause: RefusalCause, before = true) => {
      this.#record(host, cause);
      if (before) client.end(`HTTP/1.1 ${STATUS[cause] ?? "403 Forbidden"}\r\nx-refused: ${cause}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
      else client.destroy();
    };
    const first = this.#refusal(target, host, port);
    if (first !== undefined) { refuse(first); return; }

    const addresses = await withLimit(this.#parts.lookup(host).catch(() => []), this.#limits.start_ms, []);
    const address = addresses[0];
    if (address === undefined) { refuse("no-address"); return; }
    // One private address in the answer is sufficient to refuse the full answer.
    if (!addresses.every(isPublicAddress)) { refuse("address"); return; }

    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const hello = await readHello(client, head, this.#limits.start_ms);
    if (typeof hello === "string") { refuse(hello, false); return; }
    if (hello.server_name !== host) { refuse("other-server-name", false); return; }
    // The list can become smaller during each wait.
    if (!this.#hosts.has(host)) { refuse("not-permitted", false); return; }
    await this.#join(host, client, address, hello.data);
  }

  #join(host: string, client: Duplex, address: string, data: Buffer): Promise<void> {
    if (client.destroyed) return Promise.resolve();
    return new Promise((done) => {
      const upstream = this.#parts.connect(address, 443);
      let up = 0, down = 0, connected = false, ended = false;
      const end = (cause?: ConnectionRecord["cause"]) => {
        if (ended) return;
        ended = true;
        for (const t of [life, idle]) clearTimeout(t);
        this.#open.delete(remove);
        client.destroy();
        upstream.destroy();
        this.#parts.report({ host, decision: "permitted", ...(cause && { cause }), bytes_up: up, bytes_down: down });
        done();
      };
      const remove = () => { end("removed"); };
      this.#open.set(remove, host);
      const life = setTimeout(() => { end("time-limit"); }, this.#limits.life_ms);
      let idle = setTimeout(() => { end(connected ? "time-limit" : "no-connection"); }, this.#limits.start_ms);
      const moved = (size: number) => {
        this.#bytes += size;
        clearTimeout(idle);
        idle = setTimeout(() => { end("time-limit"); }, this.#limits.idle_ms);
        if (this.#bytes > this.#limits.bytes) end("byte-limit");
      };
      upstream.on("connect", () => { connected = true; moved(0); });
      client.on("data", (c: Buffer) => { up += c.length; moved(c.length); });
      upstream.on("data", (c: Buffer) => { down += c.length; moved(c.length); });
      upstream.on("error", () => { end(connected ? undefined : "no-connection"); });
      client.on("close", () => { end(); });
      upstream.on("close", () => { end(); });
      up += data.length;
      upstream.write(data);
      client.pipe(upstream);
      upstream.pipe(client);
    });
  }
}

function withLimit<T>(work: Promise<T>, ms: number, late: T): Promise<T> {
  return new Promise((done) => {
    const timer = setTimeout(() => { done(late); }, ms);
    void work.then((v) => { clearTimeout(timer); done(v); });
  });
}

/** Reads until the client hello is complete. Nothing goes to the host before. */
function readHello(client: Duplex, head: Buffer, ms: number): Promise<{ server_name: string; data: Buffer } | RefusalCause> {
  return new Promise((done) => {
    let data = head;
    const finish = (r: { server_name: string; data: Buffer } | RefusalCause) => {
      clearTimeout(timer);
      client.off("data", add);
      client.off("close", closed);
      client.pause();
      done(r);
    };
    const examine = () => {
      const r = readClientHello(data);
      if (r.state === "refused") finish(r.cause);
      else if (r.state === "complete") finish({ server_name: r.server_name, data });
      else if (data.length > MAX_HELLO_BYTES) finish("not-tls");
    };
    const add = (c: Buffer) => { data = Buffer.concat([data, c]); examine(); };
    const closed = () => { finish("not-tls"); };
    const timer = setTimeout(closed, ms);
    client.on("data", add);
    client.on("close", closed);
    if (data.length > 0) examine();
  });
}
