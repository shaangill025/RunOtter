// @req DAT-6, DAT-7, DAT-8
import { z } from "zod";

/** The largest signed 64-bit integer: SQLite and Postgres can store it. */
export const MAX_MICROUSD = 9_223_372_036_854_775_807n;
const MILLION = 1_000_000n;

export class MoneyError extends Error {
  override readonly name = "MoneyError";
}

declare const brand: unique symbol;
/** An amount from 0 to MAX_MICROUSD, in micro-dollars. */
export type MicroUsd = bigint & { readonly [brand]: "MicroUsd" };

export function microUsd(value: bigint): MicroUsd {
  if (value < 0n || value > MAX_MICROUSD) throw new MoneyError(`${value.toString()} micro-dollars is out of range`);
  return value as MicroUsd;
}

export const ZERO = microUsd(0n);

/** Addition that stops with an error above the limit. It does not wrap and does not cut. */
export function addMoney(a: MicroUsd, b: MicroUsd): MicroUsd {
  return microUsd(a + b);
}

/** Subtraction that stops with an error below zero. */
export function subtractMoney(a: MicroUsd, b: MicroUsd): MicroUsd {
  return microUsd(a - b);
}

/**
 * Converts the USD amount that a person wrote in a configuration file. The conversion is exact.
 * A YAML parser gives a number. Its shortest decimal form is the text that the person wrote,
 * if that text has a maximum of six decimal places and 15 significant digits.
 */
export function parseUsd(value: string | number): MicroUsd {
  const text = typeof value === "number" ? String(value) : value;
  const m = /^(0|[1-9]\d*)(?:\.(\d{1,6}))?$/.exec(text);
  if (m === null) throw new MoneyError(`"${text}" is not a USD amount with a maximum of six decimal places`);
  if (typeof value === "number" && text.replace(".", "").length > 15)
    throw new MoneyError(`${text} has too many digits for a number; write it as a string`);
  return microUsd(BigInt(m[1] ?? "0") * MILLION + BigInt((m[2] ?? "").padEnd(6, "0")));
}

/** An amount in a configuration file. The text stays as the person wrote it. */
export const zUsd = z.union([z.string(), z.number()]).refine((v) => {
  try {
    parseUsd(v);
    return true;
  } catch (e) {
    if (e instanceof MoneyError) return false;
    throw e;
  }
}, "not a USD amount with a maximum of six decimal places");

/** One kind of unit in a call, for example input tokens. The price is for one million units. */
export interface CostPart {
  units: number;
  pricePerMillion: MicroUsd;
}

/** The cost of one call. Exact integers, and one round up at the end. */
export function callCost(parts: readonly CostPart[]): MicroUsd {
  let total = 0n;
  for (const p of parts) {
    if (!Number.isSafeInteger(p.units) || p.units < 0) throw new MoneyError(`${p.units} is not a number of units`);
    total += BigInt(p.units) * p.pricePerMillion;
  }
  return microUsd((total + MILLION - 1n) / MILLION);
}

const DECIMAL = /^(?:0|[1-9]\d*)$/;
const SIGNED = /^(?:0|-?[1-9]\d*)$/;

/** The stored form: a decimal string. It keeps each digit in canonical JSON. */
export const zMicroUsd = z
  .string()
  .regex(DECIMAL)
  .refine((s) => DECIMAL.test(s) && BigInt(s) <= MAX_MICROUSD, "out of range");

/** The stored form of a difference. Only `budget.reconciled` uses it. */
export const zMicroUsdDifference = z
  .string()
  .regex(SIGNED)
  .refine((s) => {
    if (!SIGNED.test(s)) return false;
    const v = BigInt(s);
    return v <= MAX_MICROUSD && v >= -MAX_MICROUSD;
  }, "out of range");

export function fromStored(text: string): MicroUsd {
  return microUsd(BigInt(zMicroUsd.parse(text)));
}

export function toStored(value: MicroUsd): string {
  return value.toString();
}
