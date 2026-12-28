// @req VER-11
const HIDDEN = "[secret hidden]";
/** An `sk-` key has a known prefix, a digit, or a capital letter. A usual file name with only small letters has none of them. */
const SK_KEY = /\bsk-(?:ant|proj|svcacct|admin|or)-|[A-Z0-9]/;

/**
 * Known forms of secrets. The list is not complete: a secret with no known form stays in the output. The text is latin1, so
 * a byte of a UTF-8 character can look like a space for `\s`. A pattern must name ASCII white space: `[\t-\r ]`.
 *
 * The text can be hostile. The time of a pattern must grow with the length of the text, and not with its square: two
 * starts of a pattern must not read the same long part again. Do not limit a length instead: the end of a key would stay visible.
 * Write `(?=x{20})x+` and not `x{20,}`: with a text of 20 MiB, the second form is an error of the engine.
 */
const PATTERNS: readonly (readonly [RegExp, string | ((found: string) => string)])[] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, HIDDEN],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, HIDDEN],
  [/\bgh[pousr]_(?=[A-Za-z0-9]{20})[A-Za-z0-9]+/g, HIDDEN],
  [/\bgithub_pat_(?=[A-Za-z0-9_]{20})[A-Za-z0-9_]+/g, HIDDEN],
  [/\bglpat-(?=[A-Za-z0-9_-]{16})[A-Za-z0-9_-]+/g, HIDDEN],
  [/\bxox[abeoprs]-(?=[A-Za-z0-9-]{10})[A-Za-z0-9-]+/g, HIDDEN],
  [/\bnpm_(?=[A-Za-z0-9]{30})[A-Za-z0-9]+/g, HIDDEN],
  [/\bAIza(?=[A-Za-z0-9_-]{30})[A-Za-z0-9_-]+/g, HIDDEN],
  // An old key with only small letters stays visible: it is very improbable. A file name with a digit is hidden.
  [/\bsk-(?=[A-Za-z0-9_-]{20})[A-Za-z0-9_-]+/g, (found) => (SK_KEY.test(found) ? HIDDEN : found)],
  [/\b[rs]k_(?:live|test)_(?=[A-Za-z0-9]{16})[A-Za-z0-9]+/g, HIDDEN],
  [/(?<=\b[a-z][a-z0-9+.-]*:\/\/[^\t-\r /:@]*:)[^\t-\r /@]+(?=@)/gi, HIDDEN],
  // The first group is necessary for the time: only the first character after the white space reads the white space again.
  [/(?=[A-Za-z0-9._~+/=-]{8})(?<=\bauthorization[\t-\r ]*[:=][\t-\r ]*["']?(?:bearer|basic|token)[\t-\r ]+)[A-Za-z0-9._~+/=-]+/gi, HIDDEN],
];

/**
 * Hides each JSON Web Token: three parts with a point between them, and `eyJ` at the start of a word in the first one.
 * One pattern for this would read a long part again for each `eyJ` in it.
 */
function hideWebTokens(text: string): string {
  const start = /\beyJ[A-Za-z0-9_-]{8}/g;
  const other = /[^A-Za-z0-9_-]/g;
  const endOfPart = (from: number): number => {
    other.lastIndex = from;
    return other.exec(text)?.index ?? text.length;
  };
  /** The end of the next part, if there is a point and a part that is long enough. */
  const next = (end: number): number | undefined => {
    if (text[end] !== ".") return undefined;
    const last = endOfPart(end + 1);
    return last - end > 8 ? last : undefined;
  };
  let result = "";
  let done = 0;
  for (let found = start.exec(text); found !== null; found = start.exec(text)) {
    const first = endOfPart(found.index);
    const second = next(first);
    const third = second === undefined ? undefined : next(second);
    // With no token here, a different `eyJ` in the same part gives none too.
    start.lastIndex = third ?? first;
    if (third === undefined) continue;
    result += text.slice(done, found.index) + HIDDEN;
    done = third;
  }
  return result + text.slice(done);
}

/** Hides known secrets in text or in other bytes. `values` are secrets that the caller knows. */
export function hideSecrets(content: Uint8Array, values: readonly string[] = []): Buffer {
  // latin1 keeps each byte, so contents that are not text do not change.
  let text = Buffer.from(content).toString("latin1");
  for (const v of values) if (v.length >= 8) text = text.replaceAll(Buffer.from(v, "utf8").toString("latin1"), HIDDEN);
  for (const [pattern, change] of PATTERNS) text = typeof change === "string" ? text.replace(pattern, change) : text.replace(pattern, change);
  return Buffer.from(hideWebTokens(text), "latin1");
}
