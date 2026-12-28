import { VERIFY_EXIT } from "@harness/contracts";
import { IncorrectInputError } from "@harness/verification";
import { decide } from "./commands/decide.ts";
import { init } from "./commands/init.ts";
import { plan } from "./commands/plan.ts";
import { policy } from "./commands/policy.ts";
import { repo } from "./commands/repo.ts";
import { revoke } from "./commands/revoke.ts";
import { run } from "./commands/run.ts";
import { status } from "./commands/status.ts";
import { stop } from "./commands/stop.ts";
import { type Output, printable } from "./commands/shared.ts";

export type { Output } from "./commands/shared.ts";

/** All groups. A stream of M2 changes only the file of its group. */
const GROUPS = [repo, init, policy, revoke, run, plan, decide, status, stop];
const COMMANDS = new Map(GROUPS.flatMap((g) => Object.entries(g.commands)));
const USAGE = ["Usage: harness repo <command>", ...GROUPS.map((g) => g.usage).filter((u) => u !== "")].join("\n\n");

/** Gives the exit code. An unexpected error is a failure, never a success. */
export async function main(args: string[], io: Output, signal?: AbortSignal): Promise<number> {
  try {
    const [first = "", second] = args;
    const one = first.includes(" ") ? undefined : COMMANDS.get(first);
    const two = second === undefined ? undefined : COMMANDS.get(`${first} ${second}`);
    const isArea = [...COMMANDS.keys()].some((name) => name.startsWith(`${first} `));
    // Only alone: with a commit, code 0 would look like a successful verification.
    if (args.at(-1) === "--help" && (args.length === 1 || (args.length === 2 && (isArea || one !== undefined)) || (args.length === 3 && two !== undefined))) {
      io.out(USAGE);
      return 0;
    }
    const command = two ?? one;
    if (command === undefined) throw new IncorrectInputError(`unknown command\n${USAGE}`);
    return await command(args.slice(two === undefined ? 1 : 2), io, signal);
  } catch (e) {
    io.err(`harness: ${printable(e instanceof Error ? e.message : String(e), true)}`);
    return e instanceof IncorrectInputError ? VERIFY_EXIT.incorrect : VERIFY_EXIT.failed;
  }
}
