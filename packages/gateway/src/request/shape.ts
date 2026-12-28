// @req GW-3
import { CallRefused } from "../errors.ts";

export type Fields = Record<string, unknown>;
/** Examines a value and gives a copy with only the fields that it knows. Thus nothing goes to a provider that was not examined. */
export type Shape = (value: unknown, at: string) => unknown;

const fail = (at: string, message: string): never => {
  throw new CallRefused("invalid-request", `${at}: ${message}`);
};
/** A name of the caller in a message: short, and with no control character. */
const shown = (name: string) => JSON.stringify(name.slice(0, 60));

export const isFields = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);

export const text: Shape = (v, at) => (typeof v === "string" ? v : fail(at, "must be a text"));
export const flag: Shape = (v, at) => (typeof v === "boolean" ? v : fail(at, "must be true or false"));
export const positive: Shape = (v, at) => (Number.isSafeInteger(v) && (v as number) > 0 ? v : fail(at, "must be a whole number above zero"));
export const decimal: Shape = (v, at) => (typeof v === "number" ? v : fail(at, "must be a number"));
/** Data of the caller with no fixed form, for example the arguments of a tool. Its bytes count for the limit of the input. */
export const data: Shape = (v, at) => (isFields(v) ? v : fail(at, "must be an object"));

export const one = (...values: readonly (string | boolean | null)[]): Shape => (v, at) =>
  values.some((x) => x === v) ? v : fail(at, `must be ${values.map((x) => JSON.stringify(x)).join(" or ")}`);

export const list = (item: Shape, max = Infinity): Shape => (v, at) => {
  if (!Array.isArray(v)) return fail(at, "must be a list");
  if (v.length > max) return fail(at, `has more than ${max} items`);
  return v.map((x, i) => item(x, `${at}[${i}]`));
};

export const either = (string: Shape, items: Shape): Shape => (v, at) => (typeof v === "string" ? string(v, at) : items(v, at));

export const fields = (required: Readonly<Record<string, Shape>>, optional: Readonly<Record<string, Shape>> = {}): Shape => (v, at) => {
  if (!isFields(v)) return fail(at, "must be an object");
  for (const name of Object.keys(v)) if (!Object.hasOwn(required, name) && !Object.hasOwn(optional, name)) fail(at, `the field ${shown(name)} is not permitted`);
  const out: Fields = {};
  for (const [name, shape] of Object.entries(required)) {
    if (!Object.hasOwn(v, name)) fail(at, `the field ${shown(name)} is necessary`);
    out[name] = shape(v[name], `${at}.${name}`);
  }
  for (const [name, shape] of Object.entries(optional)) if (Object.hasOwn(v, name)) out[name] = shape(v[name], `${at}.${name}`);
  return out;
};

/** The field `type` selects the form. A type that is not in the table is refused. */
export const byType = (table: Readonly<Record<string, Shape>>, missing?: string): Shape => (v, at) => {
  if (!isFields(v)) return fail(at, "must be an object");
  const type = v["type"] ?? missing;
  const shape = typeof type === "string" && Object.hasOwn(table, type) ? table[type] : undefined;
  return shape === undefined ? fail(at, `the type ${typeof type === "string" ? shown(type) : "of this item"} is not permitted`) : shape(v, at);
};

export const refuse = (message: string): Shape => (_, at) => fail(at, message);
