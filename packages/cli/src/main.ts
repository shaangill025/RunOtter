// @req REPO-1, REPO-6, VER-8, VER-14, VER-15, VER-17, VER-23, REPO-10
import { type ParseArgsConfig, parseArgs } from "node:util";
import { VERIFY_EXIT, type VerifyReport } from "@harness/contracts";
import { type VerifyArguments, auditRepository, initRepository, verifyCommit } from "@harness/repo-harness";
import { IncorrectInputError } from "@harness/verification";

export interface Output {
  out(line: string): void;
  err(line: string): void;
}

const USAGE = `Usage: harness repo <command>

harness repo init [--target <branch>]
  Makes the repo harness in the working files. It changes no file that exists.

harness repo audit [<full SHA>]
  Gives four scores for the files of a commit. The default is the commit of HEAD.

harness repo verify <full SHA> [options]
  Without --execute-on-host, the command examines the commit and executes no code of it.

  --base <SHA>               the base commit, for the changes and for the checks
  --target <branch>          the target branch; the checks come from its newest commit
  --accept=<SHA>             a person accepted the protected changes of this commit
  --decision-ref <text>      the record of that decision
  --execute-on-host=<SHA>    execute the code of this commit on this computer, with no isolation
  --basis <basis>            trusted-commit, fixture, or isolated-ci
  --tool-path <folder>       add a folder to the search path of the commands (can be repeated)
  --evidence <folder>        the evidence store, outside the repository

Exit codes of verify: 0 passed, 1 failed, 2 a person must decide, 3 not executed, 4 only the checks of the commit itself passed, 64 incorrect input
Exit codes of init and audit: 0 complete, 1 unexpected error, 64 incorrect input. The scores of audit have no effect on the code.`;

const VERIFY_OPTIONS = {
  base: { type: "string" }, target: { type: "string" }, accept: { type: "string" }, "decision-ref": { type: "string" },
  "execute-on-host": { type: "string" }, basis: { type: "string" }, evidence: { type: "string" },
  "tool-path": { type: "string", multiple: true },
} as const;
const INIT_OPTIONS = { target: { type: "string" } } as const;

/** Incorrect or repeated options stop the command before all other work. */
function parse<O extends NonNullable<ParseArgsConfig["options"]>>(args: string[], options: O) {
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

function readVerifyArguments(args: string[]): VerifyArguments {
  const { values: v, positionals } = parse(args, VERIFY_OPTIONS);
  const [commit, ...more] = positionals;
  if (commit === undefined || more.length > 0) throw new IncorrectInputError("give exactly one commit");
  return {
    repository: process.cwd(), commit, toolPaths: v["tool-path"] ?? [],
    ...(v.base === undefined ? {} : { base: v.base }), ...(v.target === undefined ? {} : { target: v.target }),
    ...(v.accept === undefined ? {} : { accept: v.accept }), ...(v["decision-ref"] === undefined ? {} : { decisionRef: v["decision-ref"] }),
    ...(v["execute-on-host"] === undefined ? {} : { executeOnHost: v["execute-on-host"] }), ...(v.basis === undefined ? {} : { basis: v.basis }),
    ...(v.evidence === undefined ? {} : { evidence: v.evidence }),
  };
}

type Command = (args: string[], io: Output, signal?: AbortSignal) => Promise<number>;

const COMMANDS: Readonly<Record<string, Command>> = {
  async init(args, io) {
    const { values, positionals } = parse(args, INIT_OPTIONS);
    if (positionals.length > 0) throw new IncorrectInputError("init has no arguments, only the option --target");
    const r = await initRepository({ repository: process.cwd(), ...(values.target === undefined ? {} : { target: values.target }) });
    for (const p of r.created) io.out(`created: ${p}`);
    for (const p of r.kept) io.out(`not changed: ${p}`);
    for (const n of r.notes) io.out(`note: ${n}`);
    return 0;
  },

  async audit(args, io) {
    const { positionals } = parse(args, {});
    const [commit, ...more] = positionals;
    if (more.length > 0) throw new IncorrectInputError("give a maximum of one commit");
    const r = await auditRepository({ repository: process.cwd(), ...(commit === undefined ? {} : { commit }) });
    io.out(`commit: ${r.commit} (files that are not committed have no effect)`);
    for (const i of r.items) {
      io.out(`${i.name}: ${i.score} of ${i.score + i.missing.length}`);
      for (const m of i.missing) io.out(printable(`  rule ${m.rule} is not satisfied: ${m.reason}`));
    }
    io.out("The scores show that the content exists. They do not show that it is good.");
    return 0;
  },

  async verify(args, io, signal) {
    const a = readVerifyArguments(args);
    if (a.executeOnHost !== undefined) io.err("harness: the code of the commit gets all permissions of the user on this computer.");
    const { report, reportFile } = await verifyCommit(a, process.env, signal);
    for (const line of summary(report)) io.out(printable(line));
    io.out(printable(`report: ${reportFile}`));
    return report.exit_code;
  },
};

/** Gives the exit code. An unexpected error is a failure, never a success. */
export async function main(args: string[], io: Output, signal?: AbortSignal): Promise<number> {
  try {
    const [area, name = "", ...rest] = args;
    const command = area === "repo" && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
    // Only alone: with a commit, code 0 would look like a successful verification.
    if (args.at(-1) === "--help" && (args.length === 1 || (area === "repo" && (args.length === 2 || (args.length === 3 && command !== undefined))))) {
      io.out(USAGE);
      return 0;
    }
    if (command === undefined) throw new IncorrectInputError(`unknown command\n${USAGE}`);
    return await command(rest, io, signal);
  } catch (e) {
    io.err(`harness: ${printable(e instanceof Error ? e.message : String(e), true)}`);
    return e instanceof IncorrectInputError ? VERIFY_EXIT.incorrect : VERIFY_EXIT.failed;
  }
}

/** A path of a commit can contain control characters. They must not change the terminal or start a CI command. */
function printable(text: string, lines = false): string {
  return text.replaceAll(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => (lines && c === "\n" ? c : `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`));
}

const MEANING: Record<VerifyReport["result"], string> = {
  passed: "all checks of the rules commit passed",
  failed: "a check failed",
  "decision-required": "a person must decide; no code of the commit was executed",
  "not-executed": "the static inspection passed; the code was not executed",
  "candidate-checks-passed": "only checks that the commit defined for itself passed; this is not a success",
};

function summary(r: VerifyReport): string[] {
  return [
    `commit: ${r.commit}`,
    `diff base: ${r.diff_base}`,
    `rules commit: ${r.rules_commit} (${r.base_source})`,
    `source of the checks: ${r.checks_source}`,
    `changed paths: ${r.changed_paths.length}`,
    ...r.conditions.map((c) => `${r.accepted === undefined ? "needs a decision" : "accepted"}: ${c.kind}: ${c.path}: ${c.detail}`),
    ...(r.accepted === undefined ? [] : [`decision record: ${r.accepted.decision_ref}${r.accepted.necessary ? "" : " (it was not necessary)"}`]),
    ...r.commands.map((c) => `${c.type} ${c.id}: ${c.status} (${c.duration_ms} ms)${c.detail === undefined ? "" : `: ${c.detail}`}`),
    ...r.limits.map((l) => `limit: ${l}`),
    `result: ${r.result} (code ${r.exit_code}): ${MEANING[r.result]}`,
  ];
}
