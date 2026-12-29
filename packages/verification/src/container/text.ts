// @req SEC-3, VER-10
/** Characters that JSON does not change, but that can make a new line or change the direction of a text. */
const SPECIAL = /[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/**
 * A text of a candidate commit inside a sentence of the harness: one line in quotation marks. Without this, the name of a
 * test can contain a new line and then a sentence that looks like one of the harness. It is still only data.
 */
export function quote(text: string, max = 200): string {
  const part = text.length > max ? `${text.slice(0, max).toWellFormed()}…` : text.toWellFormed();
  return JSON.stringify(part).replace(SPECIAL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** The start and the end of one output. Errors are usually at the end. */
const HEAD = 4000, TAIL = 12_000;

/** Keeps the start and the end, and says how much is absent. */
export function shorten(text: string, head = HEAD, tail = TAIL): string {
  if (text.length <= head + tail) return text;
  const absent = text.length - head - tail;
  return `${text.slice(0, head).toWellFormed()}\n[the harness left out ${absent} characters here]\n${text.slice(-tail).toWellFormed()}`;
}
