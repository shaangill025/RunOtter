// @req RUN-10, SEC-6
import { hideSecrets } from "@harness/verification";

export const bytesOf = (text: string): number => Buffer.byteLength(text);

/** Text of an agent, a person, or a file name that the PR shows only as code: it makes no mention, no link, and no HTML. */
export class CodeText {
  readonly #secrets: readonly string[];

  /** `secrets`: values that this process knows, for example the token. */
  constructor(secrets: readonly string[]) {
    this.#secrets = secrets;
  }

  /**
   * Shows each invisible character, for example one that changes the direction of the text, and then hides the known forms of
   * secrets. The other order is not correct: a removed character could complete a secret.
   */
  clean(text: string): string {
    const visible = text.toWellFormed().replace(/\r\n?/g, "\n").replace(/[^\P{C}\n\t]|[\p{Zl}\p{Zp}\u115f\u1160\u3164\uffa0]/gu, (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`);
    return hideSecrets(Buffer.from(visible), this.#secrets).toString("utf8");
  }

  /** A block that ends only where the harness ends it: its fence is longer than each fence in the text. */
  block(text: string, limit: number): string {
    // A very long fence would use the space of the PR.
    const [shown, isCut] = cut(this.clean(text).replace(/`{17,}/g, (run) => `${"`".repeat(16)}[${run.length - 16} more]`), limit);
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
    // The entries are clean now. The limit has space for the marks of long signs.
    return `${lines.length === 0 ? "" : this.block(lines.join("\n"), limit * 2)}${missing === 0 ? "" : `\n\n**${missing} more are not shown here, because the PR has a maximum length.** The log of the run has all of them.`}`.trim();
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

/** The title is not code, so the signs of a mention and of a reference change. GitHub accepts 256 characters. */
export function titleOf(text: string, code: CodeText): string {
  const line = code.clean(text).replace(/\s+/g, " ").trim().replaceAll("@", "(at)").replace(/#(?=\d)/g, "no. ").replace(/\b(?=(?:https?:\/\/|www\.))/gi, "[link] ");
  const all = [...line];
  return all.length <= 200 ? line : `${all.slice(0, 197).join("")}...`;
}
