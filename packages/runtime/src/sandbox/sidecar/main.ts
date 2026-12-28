// @req SBX-3, SBX-8
import { lookup } from "node:dns/promises";
import { connect } from "node:net";
import type { Readable, Writable } from "node:stream";
import { type FromSidecar, type ToSidecar, lineReader } from "./messages.ts";
import { type ConnectionRecord, Proxy } from "./proxy.ts";
import { PROXY_PORT, QUESTION_PORT, type Reply, questionServer } from "./questions.ts";

/** An agent can open many connections. After this number, the harness gets only the count. */
const MAX_RECORDS = 1000;

/** IPv4 first: the network of the sidecar has no IPv6. */
async function addressesOf(host: string): Promise<string[]> {
  const all = await lookup(host, { all: true, order: "ipv4first" });
  return all.map((a) => a.address);
}

/** The program of the sidecar. It ends when the harness closes its input, so no connection stays after a crash of the harness. */
export function runSidecar(isGitService: (host: string) => boolean, input: Readable = process.stdin, output: Writable = process.stdout): void {
  const send = (m: FromSidecar) => { output.write(`${JSON.stringify(m)}\n`); };
  const waiting = new Map<number, (r: Reply) => void>();
  let next = 1, records = 0, hidden = 0, proxy: Proxy | undefined;
  const report = (r: ConnectionRecord) => {
    if (++records <= MAX_RECORDS) send({ type: "connection", ...r });
    else if (hidden++ === 0) setTimeout(() => { send({ type: "connections-not-shown", count: hidden }); hidden = 0; }, 5000).unref();
  };
  const begin = async (hosts: readonly string[]) => {
    proxy = new Proxy({ hosts, isGitService, lookup: addressesOf, connect: (host, port) => connect({ host, port }), report });
    const questions = questionServer((q, gone) => new Promise<Reply>((done) => {
      const id = next++;
      waiting.set(id, done);
      send({ type: "question", id, text: q.text, blocking: q.blocking });
      gone.addEventListener("abort", () => { if (waiting.delete(id)) { send({ type: "question-ended", id }); done({ type: "no-answer" }); } });
    }));
    await Promise.all([proxy.server, questions].map((s, i) => new Promise<void>((done, fail) => {
      s.on("error", fail).listen(i === 0 ? PROXY_PORT : QUESTION_PORT, "0.0.0.0", done);
    })));
    send({ type: "ready" });
  };
  const answer = (id: number, r: Reply) => { waiting.get(id)?.(r); waiting.delete(id); };
  input.on("data", lineReader((line) => {
    const m = JSON.parse(line) as ToSidecar;
    if (m.type === "start") void begin(m.hosts).catch(() => process.exit(1));
    else if (m.type === "hosts") { proxy?.setHosts(m.hosts); send({ type: "hosts-set", id: m.id }); }
    else answer(m.id, m.type === "answer" ? { type: "answer", text: m.text } : { type: m.type });
  }, () => process.exit(1)));
  input.on("end", () => process.exit(0));
}
