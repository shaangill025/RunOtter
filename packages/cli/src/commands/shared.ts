import { type ParseArgsConfig, parseArgs } from "node:util";
import { IncorrectInputError } from "@harness/verification";

export interface Output {
  out(line: string): void;
  err(line: string): void;
}

export type Command = (args: string[], io: Output, signal?: AbortSignal) => Promise<number>;

/** The commands of one file. The name is one word, for example `approve`, or two words, for example `repo init`. */
export interface CommandGroup {
  readonly usage: string;
  readonly commands: Readonly<Record<string, Command>>;
}

/** Incorrect or repeated options stop the command before all other work. */
export function parse<O extends NonNullable<ParseArgsConfig["options"]>>(args: string[], options: O) {
  try {
    const parsed = parseArgs({ args, options, allowPositionals: true, strict: true, tokens: true });
    const names = parsed.tokens.flatMap((t) => (t.kind === "option" && options[t.name]?.multiple !== true ? [t.name] : []));
    const twice = names.find((n, i) => names.indexOf(n) !== i);
    if (twice !== undefined) throw new Error(`--${twice} is given more than one time`);
    return parsed;
  } catch (e) {
    throw new IncorrectInputError(e instanceof Error ? e.message : String(e));
  }
}

/** A path of a commit can contain control characters. They must not change the terminal or start a CI command. */
export function printable(text: string, lines = false): string {
  return text.replaceAll(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => (lines && c === "\n" ? c : `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`));
}
