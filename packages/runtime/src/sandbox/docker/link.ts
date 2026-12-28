// @req SBX-3, SBX-8, POL-17
import type { Socket } from "node:net";
import { type FromSidecar, type ToSidecar, lineReader } from "../sidecar/messages.ts";
import type { ConnectionRecord } from "../sidecar/proxy.ts";
import { type Reply, parseQuestion } from "../sidecar/questions.ts";
import { Demultiplexer } from "./engine.ts";

/** The start of a container can be slow on a computer with much work. */
const START_MS = 60_000, ANSWER_MS = 10_000;

export interface LinkEvents {
  /** `undefined`: nobody can answer in this container, so the question is refused. */
  readonly question: (text: string, blocking: boolean) => Promise<Reply> | undefined;
  readonly connection: (record: ConnectionRecord) => void;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** The sidecar reads data of the container, so the harness examines each message again. `undefined`: not valid. */
export function parseFromSidecar(line: string): FromSidecar | undefined {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (typeof m !== "object" || (m as unknown) === null) return undefined;
  const { type, id, ...rest } = m;
  switch (type) {
    case "ready": return { type };
    case "hosts-set":
    case "question-ended": return isCount(id) ? { type, id } : undefined;
    case "question": {
      const q = parseQuestion(JSON.stringify({ type, ...rest }));
      return q !== undefined && isCount(id) ? { ...q, id } : undefined;
    }
    case "connections-not-shown": return isCount(m["count"]) ? { type, count: m["count"] } : undefined;
    case "connection": {
      const { host, decision, cause, bytes_up, bytes_down } = m;
      if (typeof host !== "string" || host.length > 253 || (decision !== "permitted" && decision !== "refused") || !isCount(bytes_up) || !isCount(bytes_down)) return undefined;
      if (cause !== undefined && (typeof cause !== "string" || !/^[a-z0-9-]{1,40}$/.test(cause))) return undefined;
      return { type, host, decision, ...(cause !== undefined && { cause: cause as NonNullable<ConnectionRecord["cause"]> }), bytes_up, bytes_down };
    }
    default: return undefined;
  }
}

/** The end of the harness of the connection to one sidecar: its standard input and output. The sidecar has no port to the host. */
export class SidecarLink {
  readonly #socket: Socket;
  readonly #events: LinkEvents;
  readonly #waiting = new Map<number, () => void>();
  readonly #questions = new Set<number>();
  #ready: () => void = () => undefined;
  #next = 1;
  #closed = false;
  readonly #isReady = new Promise<void>((done) => { this.#ready = done; });

  constructor(socket: Socket, events: LinkEvents) {
    this.#socket = socket;
    this.#events = events;
    const read = lineReader((line) => { this.#receive(line); }, () => { this.close(); });
    const streams = new Demultiplexer((stream, part) => { if (stream === 1) read(part); });
    socket.on("data", (c) => { streams.add(c); });
    socket.on("error", () => { this.close(); });
    socket.on("close", () => { this.close(); });
    socket.on("end", () => { this.close(); });
  }

  get closed(): boolean { return this.#closed; }
  /** The time limit of a command does not count while a person thinks (RUN-23). */
  get hasOpenQuestion(): boolean { return this.#questions.size > 0; }

  #send(m: ToSidecar): void {
    if (!this.#closed) this.#socket.write(`${JSON.stringify(m)}\n`);
  }

  #receive(line: string): void {
    const m = parseFromSidecar(line);
    if (m === undefined) { this.close(); return; }
    if (m.type === "ready") this.#ready();
    else if (m.type === "hosts-set") { this.#waiting.get(m.id)?.(); this.#waiting.delete(m.id); }
    else if (m.type === "question-ended") this.#questions.delete(m.id);
    else if (m.type === "connection") { const { type: _, ...record } = m; this.#events.connection(record); }
    else if (m.type === "question") {
      const { id } = m, reply = this.#events.question(m.text, m.blocking);
      if (reply === undefined) { this.#send({ type: "refused", id }); return; }
      this.#questions.add(id);
      void reply.then((r) => {
        this.#questions.delete(id);
        this.#send(r.type === "answer" ? { type: "answer", id, text: r.text } : { type: r.type, id });
      });
    }
  }

  /** Both ports operate when this is complete. */
  async start(hosts: readonly string[]): Promise<void> {
    this.#send({ type: "start", hosts });
    if (!(await this.#inTime(this.#isReady, START_MS))) throw new Error("the sidecar did not start");
  }

  /** False if the sidecar did not confirm. The caller must then stop it. */
  setHosts(hosts: readonly string[]): Promise<boolean> {
    const id = this.#next++;
    const done = new Promise<void>((r) => { this.#waiting.set(id, r); });
    this.#send({ type: "hosts", id, hosts });
    return this.#inTime(done);
  }

  #inTime(work: Promise<void>, ms = ANSWER_MS): Promise<boolean> {
    return new Promise((done) => {
      const timer = setTimeout(() => { done(false); }, ms);
      const closed = () => { clearTimeout(timer); done(false); };
      if (this.#closed) { closed(); return; }
      this.#socket.once("close", closed);
      void work.then(() => { clearTimeout(timer); this.#socket.off("close", closed); done(true); });
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#questions.clear();
    this.#socket.destroy();
  }
}
