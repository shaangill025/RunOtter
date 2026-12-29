// @req RUN-10, SEC-6
import { hideSecrets } from "@harness/verification";

export const bytesOf = (text: string): number => Buffer.byteLength(text);

/** Control and format characters, and each other character that has no form of its own, for example a variation selector. */
const INVISIBLE = /[^\P{C}\n\t]|[\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** Text of an agent, a person, or a file name that the PR shows only as code: it makes no mention, no link, and no HTML. */
export class CodeText {
  readonly #secrets: readonly string[];

  /** `secrets`: values that this process knows, for example the token. */
  constructor(secrets: readonly string[]) {
    this.#secrets = secrets;
  }

  /**
   * Hides the known forms of secrets, and then shows each invisible character, for example one that changes the direction of
   * the text. The other order is not correct: the sign for a character can hide the start or the end of a secret.
   *
   * If a secret is there only without the invisible characters, the text loses them, and the secret is hidden.
   */
  clean(text: string): string {
    const hide = (t: string) => hideSecrets(Buffer.from(t), this.#secrets).toString("utf8");
    const hidden = hide(text.toWellFormed()).replace(/\r\n?/g, "\n"), bare = hidden.replace(INVISIBLE, ""), safe = hide(bare);
    const visible = safe === bare ? hidden.replace(INVISIBLE, (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`) : safe;
    // The fence of a block is longer than each run of this sign, so a long run would use the space of the PR two times more.
    return visible.replace(/`{17,}/g, (run) => `${"`".repeat(16)}[${run.length - 16} more]`);
  }

  /** A clean text in one line. The signs for a line end come last, because an `n` before a secret hides its start. */
  line(text: string): string {
    return this.clean(text).replaceAll("\n", "\\n");
  }

  /** A block that ends only where the harness ends it: its fence is longer than each fence in the text. */
  block(text: string, limit: number): string {
    const [shown, isCut] = cut(this.clean(text), limit);
    const fence = fenceFor(shown, 3);
    return `${fence}\n${shown === "" ? "(empty)" : shown}\n${fence}${isCut ? "\n\nThe harness cut the text above, because it is too long for a PR." : ""}`;
  }

  /** One block with one entry for each text. A second line of a text cannot look like a new entry. */
  list(texts: readonly string[], limit: number, longest = 1000): string {
    const lines: string[] = [];
    let size = 0;
    for (const t of texts) {
      const [entry, isCut] = cut(this.clean(t), longest), line = `- ${entry.replaceAll("\n", "\n    ")}${isCut ? " [cut by the harness]" : ""}`;
      size += bytesOf(line) + 1;
      if (size > limit) break;
      lines.push(line);
    }
    const missing = texts.length - lines.length;
    return `${lines.length === 0 ? "" : this.block(lines.join("\n"), limit)}${missing === 0 ? "" : `\n\n**${missing} more are not shown here, because the PR has a maximum length.** The log of the run has all of them.`}`.trim();
  }
}

/** A value of the harness with a known form, for example an ID or a hash. It is the only text that can be in a table. */
export function value(text: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,254}$/.test(text) ? `\`${text}\`` : "(not valid)";
}

function fenceFor(text: string, shortest: number): string {
  let longest = 0;
  for (const [run] of text.matchAll(/`+/g)) longest = Math.max(longest, run.length);
  return "`".repeat(Math.max(shortest, longest + 1));
}

/** Cuts between two characters. Call it only with a clean text, because a part of a secret has no known form. */
function cut(text: string, limit: number): [string, boolean] {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return [text, false];
  let end = limit;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return [bytes.toString("utf8", 0, end), true];
}

/**
 * The title is not code, so the signs of a mention, of a reference, and of an address change: a squash merge copies the title
 * into the commit, and there `Fixes GH-12` or the address of an issue can close it. GitHub accepts 256 characters.
 */
export function titleOf(text: string, code: CodeText): string {
  const line = code.clean(text).replace(/\s+/g, " ").trim().replaceAll("@", "(at)").replace(/(?:#|\bgh-)(?=\d)/gi, "no. ").replaceAll("://", ": //");
  const [start, isCut] = cut(line, 200);
  return isCut ? `${start}...` : line;
}
