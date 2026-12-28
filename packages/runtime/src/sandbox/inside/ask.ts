// @req SBX-8, RUN-23
import { request } from "node:http";
import { type Answer, MAX_QUESTION_BYTES, QUESTION_PORT, SIDECAR_HOST } from "../sidecar/questions.ts";

export const ASK_CODES = { answered: 0, usage: 2, noAnswer: 3, refused: 4, noChannel: 5 } as const;

/** `harness ask` in the container. It prints only the answer of the person. "No answer" has its own code, so a text cannot look like it. */
export async function askCommand(args: readonly string[], write: (stream: "out" | "err", text: string) => void, host = SIDECAR_HOST, port = QUESTION_PORT): Promise<number> {
  const [command, ...rest] = args;
  const blocking = rest[0] === "--blocking";
  const text = (blocking ? rest.slice(1) : rest).join(" ");
  if (command !== "ask" || text.trim() === "" || text.startsWith("--") || Buffer.byteLength(text) > MAX_QUESTION_BYTES) {
    write("err", `Use: harness ask [--blocking] <question>\nThe question can have a maximum of ${MAX_QUESTION_BYTES} bytes.\n`);
    return ASK_CODES.usage;
  }
  let answer: Answer | number;
  try {
    answer = await send(host, port, JSON.stringify({ type: "question", text, blocking }));
  } catch {
    write("err", "The channel to the harness does not operate.\n");
    return ASK_CODES.noChannel;
  }
  if (typeof answer === "number") {
    write("err", `The harness refused the question (${answer}).\n`);
    return ASK_CODES.refused;
  }
  if (answer.type === "no-answer") {
    write("err", "no answer\n");
    return ASK_CODES.noAnswer;
  }
  write("out", `${answer.text}\n`);
  return ASK_CODES.answered;
}

function send(host: string, port: number, body: string): Promise<Answer | number> {
  return new Promise((done, fail) => {
    const req = request({ host, port, method: "POST", path: "/ask", agent: false, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c: Buffer) => parts.push(c)).on("error", fail).on("end", () => {
        if (res.statusCode !== 200) { done(res.statusCode ?? 0); return; }
        try {
          done(JSON.parse(Buffer.concat(parts).toString("utf8")) as Answer);
        } catch {
          fail(new Error("the answer is not valid"));
        }
      });
    });
    req.on("error", fail);
    req.end(body);
  });
}
