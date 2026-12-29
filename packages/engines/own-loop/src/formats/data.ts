// @req GW-4
import { type Answer, type AnswerReader, type AssistantBlock, BrokenAnswer, type ToolCall } from "../messages.ts";

export type Fields = Readonly<Record<string, unknown>>;
export const isFields = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);
export const fieldsOf = (v: unknown): Fields => (isFields(v) ? v : {});
/** `again`: a new call can have a different result. */
export const broken = (message: string, again = false): never => { throw new BrokenAnswer(message, again); };
export const textIn = (f: Fields, name: string): string => {
  const v = f[name];
  return typeof v === "string" ? v : broken(`the field ${name} is not a text`);
};
export const countIn = (f: Fields, name: string): number => {
  const v = f[name];
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;
};

/** Each part of an emoji that JSON can write as `\\ud83d`. */
const HALF = /\\+ud[89a-f][0-9a-f]{2}/gi;
/** One half of an emoji in an argument: a provider can refuse it in each later request. */
function isWellFormed(v: unknown): boolean {
  if (typeof v === "string") return v.isWellFormed();
  return typeof v !== "object" || v === null || Object.entries(v).every(([k, x]) => k.isWellFormed() && isWellFormed(x));
}

/** The arguments of a call. A text that is not one JSON object never becomes a call that operates. */
export function callOf(id: string, name: string, text: string): ToolCall {
  try {
    const input: unknown = JSON.parse(text);
    if (isFields(input) && isWellFormed(input)) return { id, name, input };
  } catch { /* The model gets the text back as an error. */ }
  return { id, name, invalid: text.toWellFormed().replaceAll(HALF, "\ufffd") };
}

/** The rules that both formats have for a complete answer. */
export function complete({ blocks, ...rest }: Answer): Answer {
  const answer = { ...rest, blocks: blocks.map((b) => (b.type === "text" ? { ...b, text: b.text.toWellFormed() } : b)) };
  const ids = answer.blocks.flatMap((b) => (b.type === "call" ? [b.id] : []));
  if (new Set(ids).size !== ids.length) broken("two calls have the same ID");
  if (ids.includes("")) broken("a call has no ID");
  if (answer.end === "tools" && ids.length === 0) broken("the model waits for a tool, but there is no call");
  if (answer.end === "done" && ids.length > 0) broken("the answer has a call, but the model does not wait for it");
  return answer;
}

/** A provider refuses a text with no characters or only spaces in a later request. */
export const isEmpty = (b: AssistantBlock): boolean => b.type === "text" && b.text.trim() === "";

const MAX_STREAM = 64 * 1024 * 1024;

/** Text that is not correct stays not correct, so there is no new call. */
function parse<T>(read: () => T): T {
  try {
    return read();
  } catch (e) {
    throw new BrokenAnswer("the answer cannot be read", false, { cause: e });
  }
}

/**
 * Reads server-sent events from bytes in pieces of each size. An event counts only after its empty line. It throws
 * `BrokenAnswer` if the stream ends before the end event.
 */
export async function readAnswer(chunks: AsyncIterable<Uint8Array>, reader: AnswerReader): Promise<Answer> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let rest = "", data: string[] = [], size = 0;
  try {
    for await (const chunk of chunks) {
      size += chunk.length;
      if (size > MAX_STREAM) broken("the answer is too large");
      const lines = (rest + parse(() => decoder.decode(chunk, { stream: true }))).split("\n");
      rest = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (line.startsWith("data:")) data.push(line.slice(line[5] === " " ? 6 : 5));
        else if (line === "" && data.length > 0) {
          const all = data.join("\n");
          data = [];
          const event = parse((): unknown => JSON.parse(all));
          const answer = isFields(event) ? reader.push(event) : broken("an event is not an object");
          if (answer !== undefined) return answer;
        }
      }
    }
  } catch (e) {
    if (e instanceof BrokenAnswer) throw e;
    throw new BrokenAnswer("the connection stopped during the answer", true, { cause: e });
  }
  return broken("the answer ended before its end event", true);
}
