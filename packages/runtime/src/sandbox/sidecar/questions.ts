// @req SBX-8, RUN-23
import { type Server, type ServerResponse, createServer } from "node:http";

/** The name of the sidecar in the network of the container, and its two ports. */
export const SIDECAR_HOST = "harness-sidecar", PROXY_PORT = 3128, QUESTION_PORT = 3129;
export const MAX_QUESTION_BYTES = 8192;
/** With JSON, one byte of a text can need six. */
const MAX_BODY_BYTES = 6 * MAX_QUESTION_BYTES + 1024;

export interface Question { readonly type: "question"; readonly text: string; readonly blocking: boolean }
export type Answer = { readonly type: "answer"; readonly text: string } | { readonly type: "no-answer" };
export type Reply = Answer | { readonly type: "refused" };

const hasOnly = (v: object, keys: readonly string[]) => Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));

/** The only message that the container can send. An unknown field, for example a run ID, is refused. */
export function parseQuestion(text: string): Question | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v) || !hasOnly(v, ["type", "text", "blocking"])) return undefined;
  const q = v as Record<string, unknown>;
  if (q["type"] !== "question" || typeof q["text"] !== "string" || typeof q["blocking"] !== "boolean") return undefined;
  if (q["text"].trim() === "" || Buffer.byteLength(q["text"]) > MAX_QUESTION_BYTES || !q["text"].isWellFormed()) return undefined;
  return { type: "question", text: q["text"], blocking: q["blocking"] };
}

/** One HTTP request with a complete question gives one answer. The server decides nothing and keeps nothing. */
export function questionServer(ask: (q: Question, gone: AbortSignal) => Promise<Reply>, maxOpen = 16): Server {
  let open = 0;
  const reply = (res: ServerResponse, status: number, body?: Answer) => {
    res.writeHead(status, { "content-type": "application/json", connection: "close" }).end(body === undefined ? undefined : JSON.stringify(body));
  };
  const server = createServer({ maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 10_000 }, (req, res) => {
    req.on("error", () => undefined);
    if (req.method !== "POST" || req.url !== "/ask") { reply(res, 404); req.destroy(); return; }
    const parts: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY_BYTES) parts.push(c);
      else if (!res.headersSent) { reply(res, 413); req.destroy(); }
    });
    req.on("end", () => {
      const q = parseQuestion(Buffer.concat(parts).toString("utf8"));
      if (size > MAX_BODY_BYTES || q === undefined) { if (!res.headersSent) reply(res, 400); return; }
      if (open >= maxOpen) { reply(res, 429); return; }
      open++;
      const gone = new AbortController();
      res.on("close", () => { if (!res.writableFinished) gone.abort(); });
      void ask(q, gone.signal).then((r) => { if (r.type === "refused") reply(res, 429); else reply(res, 200, r); }, () => { reply(res, 503); }).finally(() => { open--; });
    });
  });
  server.maxConnections = 64;
  return server;
}
