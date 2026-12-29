// @req CTX-4
import type { AssistantBlock, CallResult, Message } from "./messages.ts";

const REMOVED = "[the harness removed this text to save space]";
const SMALL = 400;

/** The first line is from the harness, and it tells how the call ended. */
const shorten = (r: CallResult): CallResult => (r.text.length <= SMALL ? r : { ...r, text: `${r.text.split("\n", 1)[0]?.slice(0, SMALL) ?? ""}\n${REMOVED}` });
const isShort = (m: Message) => m.role !== "tools" || m.results.every((r) => r === shorten(r));
const withoutReasoning = (blocks: readonly AssistantBlock[]) => blocks.filter((b) => b.type !== "reasoning");

export interface Compacted {
  readonly messages: readonly Message[];
  /** False: also the shortest conversation is too large. */
  readonly fits: boolean;
}

/**
 * Makes a conversation smaller with a fixed rule and no model call. The first `required` messages contain the goal, the
 * criteria, and the plan, and they never change. First it makes the oldest results shorter. Then it removes the oldest
 * groups: an answer with all that follows it, so no result stays without its call. The newest group stays.
 * `note` replaces the removed groups. All reasoning goes, because it is correct only with an unchanged history.
 */
export function compact(all: readonly Message[], required: number, note: (removed: number) => string, fits: (messages: readonly Message[]) => boolean): Compacted {
  const head = all.slice(0, required);
  let rest = all.slice(required).map((m): Message => (m.role === "assistant" ? { ...m, blocks: withoutReasoning(m.blocks) } : m));
  const current = () => [...head, ...rest];
  const shortenUntil = (end: number) => {
    for (let i = 0; i < end && !fits(current()); i++) {
      const m = rest[i];
      if (m?.role === "tools" && !isShort(m)) rest = rest.with(i, { ...m, results: m.results.map(shorten) });
    }
  };
  const starts = () => rest.flatMap((m, i) => (m.role === "assistant" ? [i] : []));
  shortenUntil(starts().at(-1) ?? 0);

  const groups = starts();
  const tail = rest;
  for (let n = 1; n < groups.length && !fits(current()); n++) rest = [{ role: "user", text: note(n) }, ...tail.slice(groups[n])];
  shortenUntil(rest.length);
  return { messages: current(), fits: fits(current()) };
}
