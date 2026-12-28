import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MAX_MICROUSD, MoneyError, addMoney, callCost, canonicalJson, fromStored, microUsd, parseUsd, subtractMoney,
  toStored, zMicroUsd, zMicroUsdDifference,
} from "../../src/index.ts";
import { seeded } from "../seed.ts";

const amount = fc.bigInt(0n, MAX_MICROUSD).map(microUsd);

describe("DAT-6 stored money", () => {
  it.each<[string | number, bigint]>([
    [5, 5_000_000n], ["5", 5_000_000n], [0.1, 100_000n], ["0.000001", 1n], [20.25, 20_250_000n],
    ["9223372036854.775807", MAX_MICROUSD],
  ])("converts %s USD with no loss", (usd, micro) => {
    expect(parseUsd(usd)).toBe(micro);
  });
  it.each<string | number>(["0.0000001", 0.0000001, 0.1234567, -1, "-1", "1e3", "01", "1.", ".5", "", " 1", "1,000", NaN, Infinity, 1234567890.123456])(
    "refuses %s USD",
    (usd) => {
      expect(() => parseUsd(usd)).toThrow(MoneyError);
    },
  );
  it("converts each number with six decimal places to the amount that a person wrote", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 999_999_999 }), fc.integer({ min: 0, max: 999_999 }), (whole, part) => {
        const text = `${whole}.${String(part).padStart(6, "0")}`;
        // Very small numbers have an exponent in their shortest form. A person writes them as a string.
        if (!String(Number(text)).includes("e")) expect(parseUsd(Number(text))).toBe(parseUsd(text));
      }),
      seeded(),
    );
  });
  it("keeps each digit in canonical JSON, also outside the safe integer range", async () => {
    await fc.assert(
      fc.property(amount, (a) => {
        const json = canonicalJson({ cost_microusd: toStored(a) });
        const back = JSON.parse(json) as { cost_microusd: string };
        expect(fromStored(back.cost_microusd)).toBe(a);
      }),
      seeded(),
    );
    expect(fromStored("9007199254740993")).toBe(9007199254740993n);
  });
  it("has one form for each amount", () => {
    for (const s of ["01", "+1", "1.0", "", "-1", "-0", "1e3", 1]) expect(zMicroUsd.safeParse(s).success).toBe(false);
    for (const s of ["-0", "-01", "+1"]) expect(zMicroUsdDifference.safeParse(s).success).toBe(false);
    expect(zMicroUsdDifference.safeParse("-25").success).toBe(true);
  });
});

describe("DAT-7 cost of a call", () => {
  it("rounds up one time, for the sum of the parts", () => {
    const third = microUsd(300_000n); // 0.30 USD for one million units: 0.3 micro-dollars for one unit
    expect(callCost([{ units: 1, pricePerMillion: third }])).toBe(1n);
    // Two parts of 0.3: 0.6 rounds up to 1. A round up for each part gives 2.
    expect(callCost([{ units: 1, pricePerMillion: third }, { units: 1, pricePerMillion: third }])).toBe(1n);
    expect(callCost([{ units: 10, pricePerMillion: third }])).toBe(3n);
    expect(callCost([])).toBe(0n);
  });
  it("is never below the exact cost, and is less than one micro-dollar above it", async () => {
    const part = fc.record({ units: fc.nat(2_000_000), pricePerMillion: fc.bigInt(0n, 10n ** 9n).map(microUsd) });
    await fc.assert(
      fc.property(fc.array(part, { maxLength: 6 }), (parts) => {
        const exact = parts.reduce((s, p) => s + BigInt(p.units) * p.pricePerMillion, 0n);
        const scaled = callCost(parts) * 1_000_000n;
        expect(scaled >= exact && scaled - exact < 1_000_000n).toBe(true);
      }),
      seeded(),
    );
  });
  it("never decreases when the units increase", async () => {
    await fc.assert(
      fc.property(fc.nat(10 ** 6), fc.nat(10 ** 6), amount.filter((a) => a < 10n ** 12n), (a, b, pricePerMillion) => {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        expect(callCost([{ units: lo, pricePerMillion }]) <= callCost([{ units: hi, pricePerMillion }])).toBe(true);
      }),
      seeded(),
    );
  });
  it("refuses units that are not whole numbers from zero", () => {
    for (const units of [-1, 0.5, NaN, 2 ** 53]) expect(() => callCost([{ units, pricePerMillion: microUsd(1n) }])).toThrow(MoneyError);
  });
});

describe("DAT-8 range of money", () => {
  const max = microUsd(MAX_MICROUSD);
  const one = microUsd(1n);
  it("stops with an error and does not wrap or cut", () => {
    expect(() => addMoney(max, one)).toThrow(MoneyError);
    expect(() => subtractMoney(one, max)).toThrow(MoneyError);
    expect(() => microUsd(-1n)).toThrow(MoneyError);
    expect(() => callCost([{ units: 1_000_001, pricePerMillion: max }])).toThrow(MoneyError);
    expect(callCost([{ units: 1_000_000, pricePerMillion: max }])).toBe(MAX_MICROUSD);
  });
  it("refuses a stored amount above the limit", () => {
    expect(zMicroUsd.safeParse(MAX_MICROUSD.toString()).success).toBe(true);
    expect(zMicroUsd.safeParse((MAX_MICROUSD + 1n).toString()).success).toBe(false);
    expect(zMicroUsdDifference.safeParse((-MAX_MICROUSD - 1n).toString()).success).toBe(false);
  });
});
