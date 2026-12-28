// @req VER-11
/**
 * Known forms of secrets. The list is not complete: a secret with no known form stays in the output. The text is latin1, so
 * a byte of a UTF-8 character can look like a space for `\s`. A pattern must name ASCII white space: `[\t-\r ]`.
 */
const PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  // A known prefix, or a digit or capital letter in the first 200 characters. A file name with only small letters is thus
  // not changed, but a file name with a digit is. An old key with only small letters stays visible: it is very improbable.
  // The limit of 200 keeps the time small for a long text.
  /\bsk-(?=(?:ant|proj|svcacct|admin|or)-|[a-z_-]{0,200}[A-Z0-9])[A-Za-z0-9_-]{20,}/g,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /(?<=\b[a-z][a-z0-9+.-]*:\/\/[^\t-\r /:@]*:)[^\t-\r /@]+(?=@)/gi,
  /(?<=\bauthorization[\t-\r ]*[:=][\t-\r ]*["']?(?:bearer|basic|token)[\t-\r ]+)[A-Za-z0-9._~+/=-]{8,}/gi,
];
const HIDDEN = "[secret hidden]";

/** Hides known secrets in text or in other bytes. `values` are secrets that the caller knows. */
export function hideSecrets(content: Uint8Array, values: readonly string[] = []): Buffer {
  // latin1 keeps each byte, so contents that are not text do not change.
  let text = Buffer.from(content).toString("latin1");
  for (const v of values) if (v.length >= 8) text = text.replaceAll(Buffer.from(v, "utf8").toString("latin1"), HIDDEN);
  for (const p of PATTERNS) text = text.replace(p, HIDDEN);
  return Buffer.from(text, "latin1");
}
