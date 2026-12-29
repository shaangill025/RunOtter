import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compact } from "../src/compaction.ts";
import type { AssistantBlock, Message } from "../src/messages.ts";

const size = (all: readonly Message[]) => JSON.stringify(all).length;
const HEAD: Message = { role: "user", text: "goal, criteria, plan" };
const NOTE = "note";
const group = fc.record({ calls: fc.nat(3), length: fc.nat(3000), text: fc.string({ maxLength: 50 }), reasons: fc.boolean() }).map(({ calls, length, text, reasons }, ): Message[] => {
  const ids = Array.from({ length: calls }, (_, i) => `c${i}`);
  const blocks: AssistantBlock[] = [
    ...(reasons ? [{ type: "reasoning", format: "anthropic-messages", native: { signature: "s" } } as const] : []),
    { type: "text", text: `t${text}` }, ...ids.map((id) => ({ type: "call", id, name: "read", input: {} } as const)),
  ];
  return [{ role: "assistant", blocks }, calls === 0 ? { role: "user", text: "again" } : { role: "tools", results: ids.map((id) => ({ id, ok: true, text: `line\n${"x".repeat(length)}` })) }];
});
const idsOf = (m: Message | undefined) => (m?.role === "assistant" ? m.blocks.flatMap((b) => (b.type === "call" ? [b.id] : [])) : []);

describe("CTX-4 compaction", () => {
  it("CTX-4 keeps the first message, each call with its result, and the newest group, for each conversation and size", async () => {
    await fc.assert(fc.asyncProperty(fc.array(group, { minLength: 1, maxLength: 8 }), fc.integer({ min: 0, max: 20_000 }), async (groups, limit) => {
      await Promise.resolve();
      const all = [HEAD, ...groups.flat()];
      const r = compact(all, 1, () => NOTE, (m) => size(m) <= limit);
      expect(r.messages[0]).toBe(HEAD);
      expect(r.fits).toBe(size(r.messages) <= limit);
      for (const [i, m] of r.messages.entries()) {
        // A result has its call directly before it, and each call has its result directly after it.
        if (m.role === "tools") expect(m.results.map((x) => x.id)).toEqual(idsOf(r.messages[i - 1]));
        if (idsOf(m).length > 0) expect(r.messages[i + 1]?.role).toBe("tools");
        if (m.role === "assistant") expect(m.blocks.length > 0 && m.blocks.every((b) => b.type !== "reasoning")).toBe(true);
      }
      const last = groups.at(-1)?.[0], kept = r.messages.findLast((m) => m.role === "assistant");
      expect(idsOf(kept)).toEqual(idsOf(last));
      expect(r.messages.filter((m) => m.role === "user" && m.text === NOTE).length).toBeLessThanOrEqual(1);
    }), { numRuns: 300 });
  });
  it("CTX-4 first makes the oldest results shorter, and only then removes a group", () => {
    const g = (n: number): Message[] => [{ role: "assistant", blocks: [{ type: "call", id: "c", name: "read", input: { n } }] }, { role: "tools", results: [{ id: "c", ok: true, text: `read ${n}\n${"x".repeat(1000)}` }] }];
    const all = [HEAD, ...g(1), ...g(2), ...g(3)];
    const notes: number[] = [];
    const go = (limit: number) => JSON.stringify(compact(all, 1, (n) => { notes.push(n); return NOTE; }, (m) => size(m) <= limit).messages);
    const once = go(size(all) - 500);
    expect(once.match(/x{1000}/g)).toHaveLength(2);
    expect(once).toContain("read 1\\n[the harness removed this text");
    expect(notes).toEqual([]);
    const small = go(1500);
    expect(small.match(/x{1000}/g)).toHaveLength(1);
    expect(small).toContain(NOTE);
    expect(small).toContain("read 3");
  });
});
