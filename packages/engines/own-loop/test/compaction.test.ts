import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MIN_PART, compact } from "../src/compaction.ts";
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
  return [{ role: "assistant", blocks }, calls === 0 ? { role: "user", text: "again" } : { role: "tools", results: ids.map((id) => ({ id, ok: true, text: `line\n[data]\n${"x".repeat(length)}\n[end]` })) }];
});
const idsOf = (m: Message | undefined) => (m?.role === "assistant" ? m.blocks.flatMap((b) => (b.type === "call" ? [b.id] : [])) : []);

describe("CTX-4 compaction", () => {
  it("CTX-4 keeps the first message, each call with its result, and the newest group, for each conversation and size", async () => {
    await fc.assert(fc.property(fc.array(group, { minLength: 1, maxLength: 8 }), fc.integer({ min: 0, max: 20_000 }), async (groups, limit) => {
      await Promise.resolve();
      const all = [HEAD, ...groups.flat()];
      const r = compact(all, 1, () => NOTE, { of: size, goal: limit / 2, limit });
      expect(r.messages[0]).toBe(HEAD);
      expect(r.fits).toBe(size(r.messages) <= limit);
      for (const [i, m] of r.messages.entries()) {
        // A result has its call directly before it, and each call has its result directly after it.
        if (m.role === "tools") expect(m.results.map((x) => x.id)).toEqual(idsOf(r.messages[i - 1]));
        if (idsOf(m).length > 0) expect(r.messages[i + 1]?.role).toBe("tools");
        if (m.role === "assistant") expect(m.blocks.length > 0 && m.blocks.every((b) => b.type !== "reasoning")).toBe(true);
      }
      // The model did not see the newest results: they are whole, or each has a part with a use.
      const seen = r.messages.at(-1), full = all.at(-1);
      if (seen?.role === "tools" && full?.role === "tools") {
        const whole = r.messages.with(-1, full);
        if (size(whole) <= limit) expect(seen).toEqual(full);
        for (const [i, x] of seen.results.entries()) {
          expect(x.text.endsWith("\n[end]")).toBe(true);
          expect((x.text.match(/x/g) ?? []).length).toBeGreaterThanOrEqual(Math.min(MIN_PART, (full.results[i]?.text.match(/x/g) ?? []).length));
        }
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
    const go = (limit: number) => JSON.stringify(compact(all, 1, (n) => { notes.push(n); return NOTE; }, { of: size, goal: limit, limit }).messages);
    const once = go(size(all) - 500);
    expect(once.match(/x{1000}/g)).toHaveLength(2);
    expect(once).toContain("read 1\\n[the harness removed this text");
    expect(notes).toEqual([]);
    const small = go(1500);
    expect(small.match(/x{1000}/g)).toHaveLength(1);
    expect(small).toContain(NOTE);
    expect(small).toContain("read 3");
  });
  const results = (...texts: string[]): Message[] => [
    { role: "assistant", blocks: texts.map((_, i) => ({ type: "call", id: `c${i}`, name: "read", input: {} } as const)) },
    { role: "tools", results: texts.map((t, i) => ({ id: `c${i}`, ok: true, text: `line ${i}\n[data]\n${t}\n[end]` })) },
  ];
  const textsOf = (all: readonly Message[]) => { const m = all.at(-1); return m?.role === "tools" ? m.results.map((r) => r.text) : []; };
  it("CTX-4 the newest results stay whole above the goal and below the limit, and an older result does not", () => {
    const newest = results("a".repeat(4000), "b".repeat(4000)), all = [HEAD, ...results("o".repeat(3000)), ...newest];
    const r = compact(all, 1, () => NOTE, { of: size, goal: 5000, limit: 9500 });
    expect(r.fits).toBe(true);
    expect(r.messages.slice(-2)).toEqual(newest);
    // The short form of the older step stays: its removal would not reach the goal.
    expect(JSON.stringify(r.messages)).toContain("line 0\\n[the harness removed this text");
  });
  it("CTX-4 above the limit only the largest new results become shorter, and no emoji is cut", () => {
    for (const limit of [5000, 5001, 5002, 5003]) {
      const r = compact([HEAD, ...results("s".repeat(500), "\u{1f600}".repeat(4000), "b".repeat(9000))], 1, () => NOTE, { of: size, goal: 2000, limit });
      const [small = "", emoji = "", large = ""] = textsOf(r.messages);
      expect([r.fits, small]).toEqual([true, `line 0\n[data]\n${"s".repeat(500)}\n[end]`]);
      for (const t of [emoji, large]) {
        expect(t).toMatch(/^line \d\n\[data\]\n[^]+removed the middle[^]+\n\[end\]$/);
        expect(t.length).toBeGreaterThan(1500);
        expect(t.isWellFormed()).toBe(true);
      }
      expect(size(r.messages)).toBeGreaterThan(limit - 20);
    }
  });
  it("CTX-4 a conversation with no space for a useful part of each new result does not fit", () => {
    expect(compact([HEAD, ...results(..."abcdefgh".split("").map((c) => c.repeat(3000)))], 1, () => NOTE, { of: size, goal: 1000, limit: 3000 }).fits).toBe(false);
  });
});
