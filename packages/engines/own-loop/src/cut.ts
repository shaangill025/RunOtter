// @req CTX-4
/** The start of a text. An emoji has two parts in a JavaScript text, and a provider can refuse one half of it. */
export function startOf(s: string, length: number): string {
  const cut = s.slice(0, length);
  return s.length > length && /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** The end of a text, with the same rule. */
export function endOf(s: string, length: number): string {
  const cut = s.slice(Math.max(0, s.length - length));
  return s.length > length && /^[\udc00-\udfff]/.test(cut) ? cut.slice(1) : cut;
}
