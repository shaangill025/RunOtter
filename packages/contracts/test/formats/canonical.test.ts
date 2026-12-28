import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import canonicalize from "canonicalize";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CanonicalError, canonicalJson, hashBytes, hashData } from "../../src/index.ts";
import { referenceCanonical } from "../../testing/index.ts";
import { seeded } from "../seed.ts";

const vectors = join(import.meta.dirname, "../../testing/fixtures/rfc8785");
const serializers: [string, (v: unknown) => string | undefined][] = [
  ["library", canonicalize],
  ["reference", referenceCanonical],
];

// RFC 8785, Appendix B
const NUMBERS: [string, string][] = [
  ["0000000000000000", "0"],
  ["8000000000000000", "0"],
  ["0000000000000001", "5e-324"],
  ["8000000000000001", "-5e-324"],
  ["7fefffffffffffff", "1.7976931348623157e+308"],
  ["ffefffffffffffff", "-1.7976931348623157e+308"],
  ["4340000000000000", "9007199254740992"],
  ["c340000000000000", "-9007199254740992"],
  ["4430000000000000", "295147905179352830000"],
  ["44b52d02c7e14af5", "9.999999999999997e+22"],
  ["44b52d02c7e14af6", "1e+23"],
  ["44b52d02c7e14af7", "1.0000000000000001e+23"],
  ["444b1ae4d6e2ef4e", "999999999999999700000"],
  ["444b1ae4d6e2ef4f", "999999999999999900000"],
  ["444b1ae4d6e2ef50", "1e+21"],
  ["3eb0c6f7a0b5ed8c", "9.999999999999997e-7"],
  ["3eb0c6f7a0b5ed8d", "0.000001"],
  ["41b3de4355555553", "333333333.3333332"],
  ["41b3de4355555554", "333333333.33333325"],
  ["41b3de4355555555", "333333333.3333333"],
  ["41b3de4355555556", "333333333.3333334"],
  ["41b3de4355555557", "333333333.33333343"],
  ["becbf647612f3696", "-0.0000033333333333333333"],
  ["43143ff3c1cb0959", "1424953923781206.2"],
];
const double = (hex: string) => Buffer.from(hex, "hex").readDoubleBE(0);

describe.each(serializers)("DAT-1 RFC 8785 conformance: %s", (_name, serialize) => {
  it.each(readdirSync(join(vectors, "input")))("gives the official result for %s", (file) => {
    const input: unknown = JSON.parse(readFileSync(join(vectors, "input", file), "utf8"));
    expect(serialize(input)).toBe(readFileSync(join(vectors, "output", file), "utf8"));
  });
  it.each(NUMBERS)("serializes the double %s as %s", (hex, text) => {
    expect(serialize(double(hex))).toBe(text);
  });
  it("refuses NaN, infinity, and lone surrogates", () => {
    for (const v of [double("7fffffffffffffff"), double("7ff0000000000000"), "\ud800", { "\udc00": 1 }])
      expect(() => serialize(v)).toThrow();
  });
});

describe("DAT-1 canonical hash", () => {
  it("gives the UTF-8 bytes of RFC 8785 section 3.2.4", () => {
    const sample: unknown = JSON.parse(
      String.raw`{"numbers":[333333333.33333329,4.50,2e-3,0.000000000000000000000000001],"string":"\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/","literals":[null,true,false]}`,
    );
    const text = canonicalJson(sample);
    expect(text).toBe(
      String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`,
    );
    expect(Buffer.from(text).includes(Buffer.from("e282ac", "hex"))).toBe(true);
    expect(hashData(sample)).toBe(`sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`);
  });
  it("gives known SHA-256 values", () => {
    expect(hashBytes(new Uint8Array())).toBe("sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(hashData({})).toBe("sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
  });
  it("agrees with the independent serializer for generated JSON data", async () => {
    await fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 4, stringUnit: "binary" }), (v) => {
        expect(canonicalize(v)).toBe(referenceCanonical(v));
      }),
      seeded(2000),
    );
  });
  it("agrees with the independent serializer for generated doubles", async () => {
    await fc.assert(
      fc.property(fc.double({ noNaN: true, noDefaultInfinity: true }), (v) => {
        expect(canonicalize(v)).toBe(referenceCanonical(v));
        expect(Number(canonicalize(v))).toBe(v === 0 ? 0 : v);
      }),
      seeded(5000),
    );
  });
  it("does not depend on the order of the keys, and changes with the data", async () => {
    await fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.integer(), { noNullPrototype: true }), fc.integer(), (d, n) => {
        expect(hashData(Object.fromEntries(Object.entries(d).reverse()))).toBe(hashData(d));
        const key = "added-key-that-is-not-generated";
        expect(hashData({ ...d, [key]: n })).not.toBe(hashData(d));
      }),
      seeded(),
    );
  });
  it("sorts by UTF-16 code units, not by code points", () => {
    expect(canonicalJson({ "\uFB33": 1, "\u{1F600}": 2, "10": 3, "9": 4 })).toBe('{"10":3,"9":4,"\u{1F600}":2,"\uFB33":1}');
  });
  it("does not normalize Unicode", () => {
    expect(hashData("\u00e9")).not.toBe(hashData("e\u0301"));
  });

  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  it.each<[string, unknown, string]>([
    ["undefined", { a: { b: undefined } }, "a.b"],
    ["undefined in an array", { a: [1, undefined] }, "a[1]"],
    ["a hole in an array", { a: Array(1) }, "a[0]"],
    ["bigint", { a: 1n }, "a"],
    ["a function", { a: () => 1 }, "a"],
    ["a symbol", Symbol("x"), ""],
    ["a symbol key", { [Symbol("x")]: 1 }, ""],
    ["a Date", { a: new Date(0) }, "a"],
    ["a Map", { a: new Map() }, "a"],
    ["NaN", { a: NaN }, "a"],
    ["infinity", [-Infinity], "[0]"],
    ["2^53", { a: 2 ** 53 }, "a"],
    ["1e30", { a: 1e30 }, "a"],
    ["a lone surrogate", { a: "\ud800" }, "a"],
    ["a lone surrogate in a key", { "\ud800": 1 }, ""],
    ["a cycle", cycle, "self"],
  ])("refuses %s and names its place", (_n, value, path) => {
    let error: unknown;
    try {
      hashData(value);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(CanonicalError);
    expect(error).toMatchObject({ path });
  });
  it("accepts the same object in two places, and the limits of the safe range", () => {
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
    expect(canonicalJson([Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, -0])).toBe("[9007199254740991,-9007199254740991,0]");
  });
});
