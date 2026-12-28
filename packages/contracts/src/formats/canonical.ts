// @req DAT-1
import { createHash } from "node:crypto";
import canonicalize from "canonicalize";

/** Data that RFC 8785 or this contract cannot represent without a loss. */
export class CanonicalError extends Error {
  override readonly name = "CanonicalError";
  readonly path: string;
  constructor(path: string, reason: string) {
    super(`${path === "" ? "value" : path}: ${reason}`);
    this.path = path;
  }
}

/**
 * Refuses each value that a JSON serializer would silently drop, convert, or round:
 * undefined, bigint, functions, symbols, class instances, `toJSON`, sparse arrays, cycles,
 * numbers that are not finite, whole numbers outside the safe range, and invalid Unicode.
 */
function assertRepresentable(value: unknown, path: string, open: Set<object>): void {
  switch (typeof value) {
    case "boolean":
      return;
    case "string":
      if (!value.isWellFormed()) throw new CanonicalError(path, "the string is not valid Unicode");
      return;
    case "number":
      if (!Number.isFinite(value)) throw new CanonicalError(path, "the number is not finite");
      if (Number.isInteger(value) && !Number.isSafeInteger(value))
        throw new CanonicalError(path, "the whole number is outside the safe range; use a decimal string");
      return;
    case "object":
      break;
    case "undefined":
    case "bigint":
    case "symbol":
    case "function":
      throw new CanonicalError(path, `the type ${typeof value} is not JSON data`);
  }
  if (value === null) return;
  if (open.has(value)) throw new CanonicalError(path, "the data contains a cycle");
  open.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) throw new CanonicalError(`${path}[${i}]`, "the array has a hole");
      assertRepresentable(value[i], `${path}[${i}]`, open);
    }
  } else {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new CanonicalError(path, "the object is not plain data");
    if (Object.getOwnPropertySymbols(value).length > 0) throw new CanonicalError(path, "the object has a symbol key");
    for (const [k, v] of Object.entries(value)) {
      if (!k.isWellFormed()) throw new CanonicalError(path, "a key is not valid Unicode");
      assertRepresentable(v, path === "" ? k : `${path}.${k}`, open);
    }
  }
  open.delete(value);
}

/** The RFC 8785 form of plain JSON data. */
export function canonicalJson(value: unknown): string {
  assertRepresentable(value, "", new Set());
  const text = canonicalize(value);
  if (text === undefined) throw new CanonicalError("", "the value is not JSON data");
  return text;
}

export type Sha256 = `sha256:${string}`;

export function hashBytes(bytes: Uint8Array): Sha256 {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** The hash of structured data: SHA-256 of the UTF-8 bytes of its RFC 8785 form. */
export function hashData(value: unknown): Sha256 {
  return hashBytes(new TextEncoder().encode(canonicalJson(value)));
}
