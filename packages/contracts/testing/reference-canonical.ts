/**
 * An independent RFC 8785 serializer. It exists only to compare its results with the library that production uses.
 * It shares no code with that library: it is recursive, it makes the string escapes itself,
 * and it sorts by explicit UTF-16 code units.
 */
export function referenceCanonical(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("not finite");
    return Object.is(v, -0) ? "0" : `${v}`;
  }
  if (typeof v === "string") return quote(v);
  if (Array.isArray(v)) return `[${v.map(referenceCanonical).join(",")}]`;
  if (typeof v !== "object") throw new Error("not JSON data");
  const entries = Object.entries(v).sort(([a], [b]) => compareUnits(a, b));
  return `{${entries.map(([k, x]) => `${quote(k)}:${referenceCanonical(x)}`).join(",")}}`;
}

function compareUnits(a: string, b: string): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = a.charCodeAt(i) - b.charCodeAt(i);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

const SHORT: Readonly<Record<string, string>> = {
  "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r", '"': '\\"', "\\": "\\\\",
};

function quote(s: string): string {
  let out = '"';
  for (const c of s) {
    const code = c.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) throw new Error("not valid Unicode");
    out += SHORT[c] ?? (code < 0x20 ? `\\u${code.toString(16).padStart(4, "0")}` : c);
  }
  return `${out}"`;
}
