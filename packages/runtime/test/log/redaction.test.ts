import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Redactor } from "../../src/log/redaction.ts";

// The parts are separate, so that a secret scan of this repository does not find them.
const join = (...parts: string[]) => parts.join("");
const TOKENS = [
  join("ghp", "_", "a1B".repeat(12)), join("AKIA", "ABCDEFGHIJKLMNOP"), join("sk", "-", "x9".repeat(12)), join("https://me:", "pass-word", "@host/x"),
  join("Authorization: ", "Bearer ", "abcdefgh12345678"), join("-----BEGIN PRIVATE", " KEY-----\nabc\n-----END PRIVATE", " KEY-----"),
];

describe("the redaction before the storage", () => {
  it("EVT-4 to hide secrets twice gives the same result as one time", async () => {
    const values = ["known-value-1", "known-value-1-long", "ä known välue"];
    const redactor = new Redactor();
    values.forEach((v) => { redactor.add(v); });
    const piece = fc.oneof(fc.constantFrom(...TOKENS, ...values, "[secret hidden]", "hidden]", ":", "@", " ", "-", "_"), fc.string({ unit: "binary", maxLength: 6 }));
    await fc.assert(
      fc.property(fc.array(piece, { maxLength: 8 }), (parts) => {
        const text = parts.join("");
        const once = redactor.text(text);
        expect(redactor.text(once)).toBe(once);
        expect(redactor.finds(redactor.data({ [text]: [text] }))).toBe(false);
        for (const v of values) expect(once).not.toContain(v);
      }),
      { seed: 20261228, numRuns: 1000 },
    );
  });

  it("EVT-4 hides the full value if a different known value is its start", () => {
    for (const values of [["known-value-1", "known-value-1-long"], ["known-value-1-long", "known-value-1"]]) {
      const redactor = new Redactor();
      values.forEach((v) => { redactor.add(v); });
      expect(redactor.text("a known-value-1-long b")).toBe("a [secret hidden] b");
    }
  });

  it("EVT-4 changes only texts and field names, and keeps the input", () => {
    const redactor = new Redactor();
    redactor.add("known-value-1");
    const input = { a: 1, b: null, c: [true, "x known-value-1"], "known-value-1": { d: "usual text" } };
    const copy = structuredClone(input);
    expect(redactor.data<unknown>(input)).toEqual({ a: 1, b: null, c: [true, "x [secret hidden]"], "[secret hidden]": { d: "usual text" } });
    expect(input).toEqual(copy);
    expect([redactor.finds(input), redactor.finds({ a: "usual text" })]).toEqual([true, false]);
  });

  it("EVT-4 refuses a known value that it cannot hide, and two names that become the same", () => {
    const redactor = new Redactor();
    for (const v of ["", "short", "secret hidden"]) expect(() => { redactor.add(v); }).toThrow("8 characters or more");
    redactor.add("known-value-1");
    redactor.add("known-value-2");
    expect(() => redactor.data({ "known-value-1": 1, "known-value-2": 2 })).toThrow("the same");
  });
});
