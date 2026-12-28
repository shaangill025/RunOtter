import { once } from "node:events";
import { type AddressInfo, connect } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { askCommand, ASK_CODES } from "../../src/sandbox/inside/ask.ts";
import { parseFromSidecar } from "../../src/sandbox/docker/link.ts";
import { lineReader } from "../../src/sandbox/sidecar/messages.ts";
import { type Question, type Reply, parseQuestion, questionServer } from "../../src/sandbox/sidecar/questions.ts";

const closers: (() => void)[] = [];
afterEach(() => { for (const c of closers.splice(0)) c(); });

async function channel(reply: (q: Question, gone: AbortSignal) => Promise<Reply>, maxOpen?: number) {
  const seen: Question[] = [];
  const server = questionServer((q, gone) => { seen.push(q); return reply(q, gone); }, maxOpen);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closers.push(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as AddressInfo;
  const post = (body: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}/ask`, { method: "POST", body, ...init }).then((r) => r.status);
  const ask = async (...args: string[]) => {
    const text = { out: "", err: "" };
    const code = await askCommand(args, (s, t) => { text[s] += t; }, "127.0.0.1", port);
    return { code, ...text };
  };
  return { seen, port, post, ask };
}
const question = (over: object = {}) => JSON.stringify({ type: "question", text: "Round?", blocking: false, ...over });

describe("the question channel (SBX-8)", () => {
  it("SBX-8 RUN-23 the command prints the answer, and no answer has its own code", async () => {
    const x = await channel((q) => Promise.resolve(q.blocking ? { type: "no-answer" } : { type: "answer", text: "no answer" }));
    expect(await x.ask("ask", "Round", "up?")).toEqual({ code: ASK_CODES.answered, out: "no answer\n", err: "" });
    expect(await x.ask("ask", "--blocking", "Stop?")).toMatchObject({ code: ASK_CODES.noAnswer, out: "" });
    expect(x.seen).toEqual([{ type: "question", text: "Round up?", blocking: false }, { type: "question", text: "Stop?", blocking: true }]);
    for (const args of [[], ["ask"], ["approve", "x"], ["ask", "--answer", "x"], ["ask", "a".repeat(9000)]]) expect((await x.ask(...args)).code).toBe(ASK_CODES.usage);
    expect(x.seen).toHaveLength(2);
  });

  it.each([
    ["an unknown type", question({ type: "decision" })], ["a decision", JSON.stringify({ type: "answer", text: "approved" })], ["a run ID", question({ run_id: "0043" })],
    ["a long text", question({ text: "a".repeat(8193) })], ["an empty text", question({ text: " " })], ["a missing field", JSON.stringify({ type: "question", text: "a" })],
    ["a false type of a field", question({ blocking: "yes" })], ["a list", "[]"], ["half of a text", question().slice(0, 20)], ["a very large body", question({ text: "a".repeat(200_000) })],
    ["half of a character", '{"type":"question","text":"\\ud800","blocking":false}'],
  ])("SBX-8 refuses %s, and the harness gets nothing", async (_n, body) => {
    const x = await channel(() => Promise.resolve({ type: "answer", text: "" }));
    expect(await x.post(body).catch(() => 413)).toBeGreaterThanOrEqual(400);
    expect(x.seen).toEqual([]);
  });

  it("SBX-8 half of a request gives no question", async () => {
    const x = await channel(() => Promise.resolve({ type: "answer", text: "" }));
    const s = connect(x.port, "127.0.0.1");
    s.on("error", () => undefined).write(`POST /ask HTTP/1.1\r\nhost: a\r\ncontent-length: 500\r\n\r\n${question()}`);
    await new Promise((r) => setTimeout(r, 50));
    s.destroy();
    expect(await x.post(question())).toBe(200);
    expect(x.seen).toHaveLength(1);
  });

  it("SBX-8 1,000 questions at one time: only the permitted number is open", async () => {
    let answer: (r: Reply) => void = () => undefined;
    const wait = new Promise<Reply>((r) => { answer = r; });
    const x = await channel(() => wait, 3);
    const all = Array.from({ length: 1000 }, () => x.post(question()).catch(() => 503));
    await expect.poll(() => x.seen.length).toBe(3);
    setTimeout(() => { answer({ type: "no-answer" }); }, 200);
    const codes = await Promise.all(all);
    expect(codes.filter((c) => c === 200).length).toBeLessThan(1000);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThan(0);
  });

  it("RUN-23 a command that stops ends its wait", async () => {
    let gone = false;
    const x = await channel((_q, signal) => new Promise(() => { signal.addEventListener("abort", () => { gone = true; }); }));
    const stop = new AbortController();
    const waiting = x.post(question(), { signal: stop.signal }).catch(() => "stopped");
    await expect.poll(() => x.seen.length).toBe(1);
    stop.abort();
    expect(await waiting).toBe("stopped");
    await expect.poll(() => gone).toBe(true);
  });

  it("SBX-8 a refusal and an absent channel each have a code", async () => {
    const x = await channel(() => Promise.resolve({ type: "refused" }));
    expect((await x.ask("ask", "a")).code).toBe(ASK_CODES.refused);
    expect(await askCommand(["ask", "a"], () => undefined, "127.0.0.1", 1)).toBe(ASK_CODES.noChannel);
  });
});

describe("the messages of the sidecar (SBX-8)", () => {
  it("SBX-8 the harness examines each message again", () => {
    expect(parseFromSidecar(JSON.stringify({ type: "question", id: 1, text: "a", blocking: true }))).toEqual({ type: "question", id: 1, text: "a", blocking: true });
    for (const m of [
      "", "null", "1", "{}", '{"type":"approve","id":1}', '{"type":"question","id":-1,"text":"a","blocking":true}', '{"type":"question","id":1,"text":"a","blocking":true,"run_id":"x"}',
      '{"type":"question","id":1,"text":"","blocking":true}', '{"type":"connection","host":"a","decision":"maybe","bytes_up":0,"bytes_down":0}',
      '{"type":"connection","host":"a","decision":"refused","cause":"A B","bytes_up":0,"bytes_down":0}', '{"type":"connections-not-shown","count":"1"}',
    ]) expect(parseFromSidecar(m), m).toBeUndefined();
    expect(parseQuestion("x")).toBeUndefined();
  });

  it("SBX-8 a line can come in parts, and an endless line is an error", () => {
    const lines: string[] = [];
    let failed = 0;
    const read = lineReader((l) => lines.push(l), () => { failed++; }, 10);
    const s = new PassThrough().on("data", read);
    for (const p of ["a", "b\nc", "d\n\n", "x".repeat(11), "\n"]) s.write(p);
    expect([lines, failed]).toEqual([["ab", "cd", ""], 1]);
  });
});
