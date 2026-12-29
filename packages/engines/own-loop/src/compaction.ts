// @req CTX-4
import { endOf, startOf } from "./cut.ts";
import type { AssistantBlock, CallResult, Message } from "./messages.ts";

const REMOVED = "[the harness removed this text to save space]";
const PART = "[the harness removed the middle of this text to save space]";
const SMALL = 400;
/** The smallest part of a new result that has a use. With less, the model would only repeat the same call. */
export const MIN_PART = 600;

/** The first line is from the harness, and it tells how the call ended. */
const shorten = (r: CallResult): CallResult => (r.text.length <= SMALL ? r : { ...r, text: `${startOf(r.text.split("\n", 1)[0] ?? "", SMALL)}\n${REMOVED}` });
const isShort = (m: Message) => m.role !== "tools" || m.results.every((r) => r === shorten(r));
const withoutReasoning = (blocks: readonly AssistantBlock[]) => blocks.filter((b) => b.type !== "reasoning");

/** The data of a result: all between its first two lines and its last line. These lines stay, so the data stays between its marks. */
function dataOf({ text }: CallResult): { from: number; to: number } | undefined {
  const from = text.indexOf("\n", text.indexOf("\n") + 1) + 1, to = text.lastIndexOf("\n");
  return from > 1 && to > from ? { from, to } : undefined;
}
const lengthOf = (r: CallResult) => { const d = dataOf(r); return d === undefined ? 0 : d.to - d.from; };
/** The start and the end of the data, with a maximum of `length` characters. */
function part(r: CallResult, length: number): CallResult {
  const d = dataOf(r);
  if (d === undefined || d.to - d.from <= length) return r;
  const data = r.text.slice(d.from, d.to), end = Math.floor(length / 3);
  return { ...r, text: `${r.text.slice(0, d.from)}${startOf(data, length - end)}\n${PART}\n${endOf(data, end)}${r.text.slice(d.to)}` };
}

export interface Compacted {
  readonly messages: readonly Message[];
  /** False: also the shortest conversation is larger than the limit. */
  readonly fits: boolean;
}
export interface Sizes {
  readonly of: (messages: readonly Message[]) => number;
  /** Much smaller than the limit, so that a compaction occurs rarely. */
  readonly goal: number;
  readonly limit: number;
}

/**
 * Makes a conversation smaller with a fixed rule and no model call. The first `required` messages contain the goal, the
 * criteria, and the plan, and they never change. First it makes the oldest results shorter. Then it removes the oldest
 * groups: an answer with all that follows it, so no result stays without its call. `note` replaces the removed groups.
 *
 * The newest group always stays, and the model did not see its results before. They stay whole if the conversation is
 * not larger than the limit. If it is, the largest of them get one maximum length, as large as possible, and the smaller
 * ones stay whole.
 *
 * All reasoning goes, also of the newest group. It is correct only with an unchanged history, and a provider can refuse a
 * conversation that has only a part of it. The model loses this reasoning.
 */
export function compact(all: readonly Message[], required: number, note: (removed: number) => string, { of, goal, limit }: Sizes): Compacted {
  const head = all.slice(0, required);
  let rest = all.slice(required).map((m): Message => (m.role === "assistant" ? { ...m, blocks: withoutReasoning(m.blocks) } : m));
  const size = () => of([...head, ...rest]);
  const starts = () => rest.flatMap((m, i) => (m.role === "assistant" ? [i] : []));
  const newest = () => starts().at(-1) ?? 0;
  for (let i = 0; i < newest() && size() > goal; i++) {
    const m = rest[i];
    if (m?.role === "tools" && !isShort(m)) rest = rest.with(i, { ...m, results: m.results.map(shorten) });
  }

  const groups = starts(), tail = rest;
  const without = (n: number): Message[] => [{ role: "user", text: note(n) }, ...tail.slice(groups[n])];
  // If the newest group alone is larger than the goal, the older groups do not go away for a goal that is not possible.
  const last = groups.length - 1;
  const target = last < 1 || size() <= goal || of([...head, ...without(last)]) <= goal ? goal : limit;
  for (let n = 1; n <= last && size() > target; n++) rest = without(n);

  if (size() > limit) {
    const at = newest(), whole = rest;
    const use = (length: number) => { rest = whole.map((m, i) => (i > at && m.role === "tools" ? { ...m, results: m.results.map((r) => part(r, length)) } : m)); };
    let low = MIN_PART, high = Math.max(MIN_PART, ...whole.slice(at).flatMap((m) => (m.role === "tools" ? m.results.map(lengthOf) : [])));
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      use(middle);
      if (size() <= limit) low = middle;
      else high = middle - 1;
    }
    use(low);
  }
  return { messages: [...head, ...rest], fits: size() <= limit };
}
