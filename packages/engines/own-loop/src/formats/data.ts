// @req GW-4
import { type Answer, type AnswerReader, type AssistantBlock, BrokenAnswer, type ToolCall } from "../messages.ts";

export type Fields = Readonly<Record<string, unknown>>;
export const isFields = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);
export const fieldsOf = (v: unknown): Fields => (isFields(v) ? v : {});
export const broken = (message: string): never => { throw new BrokenAnswer(message); };
export const textIn = (f: Fields, name: string): string => {
  const v = f[name];
  return typeof v === "string" ? v : broken(`the field ${name} is not a text`);
};
export const countIn = (f: Fields, name: string): number => {
  const v = f[name];
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;
};

/** The arguments of a call. A text that is not one JSON object never becomes a call that operates. */
export function callOf(id: string, name: string, text: string): ToolCall {
  try {
    const input: unknown = JSON.parse(text);
    if (isFields(input)) return { id, name, input };
  } catch { /* The model gets the text back as an error. */ }
  return { id, name, invalid: text };
}

/** The rules that both formats have for a complete answer. */
export function complete(answer: Answer): Answer {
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
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (line.startsWith("data:")) data.push(line.slice(line[5] === " " ? 6 : 5));
        else if (line === "" && data.length > 0) {
          const event: unknown = JSON.parse(data.join("\n"));
          data = [];
          const answer = isFields(event) ? reader.push(event) : broken("an event is not an object");
          if (answer !== undefined) return answer;
        }
      }
    }
  } catch (e) {
    if (e instanceof BrokenAnswer) throw e;
    throw new BrokenAnswer("the answer stopped or cannot be read", { cause: e });
  }
  return broken("the answer ended before its end event");
}
