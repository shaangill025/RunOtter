// @req POL-11, POL-12
import { lstatSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { type CaseOutcome, ConfigurationError, readLayer, readOrganization, readPolicyTests, replayPolicy, runPolicyTests } from "@harness/control-plane";
import { Redactor, openStorage } from "@harness/runtime/log";
import { IncorrectInputError, locateRepository } from "@harness/verification";
import { type CommandGroup, type Output, parse, printable } from "./shared.ts";

const POLICY = ".harness/policy.yaml";
const TABLE = ".harness/policy-tests.yaml";
const MAX_BYTES = 1024 * 1024;

const USAGE = `harness policy test
  Compares each case of ${TABLE} with the decision of ${POLICY}, in the working files.
  The policies of the organization and of the team have no effect here.

harness policy replay <file>
  Applies a proposed policy of a repository to the recorded actions of all runs, and shows each different decision.
  The log does not contain what an agent does after a different decision.

Exit codes of test: 0 each case agrees, 1 a case does not agree, 64 incorrect input, also if the table is absent
Exit codes of replay: 0 complete, also with differences, 1 a run could not be read, 64 incorrect input`;

/** A file that a repository contains is data. An agent can put a link or a pipe in its place. */
function readFile(root: string, path: string): string {
  const parts = path.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const part = parts.slice(0, i).join("/");
    const s = lstatSync(join(root, part), { throwIfNoEntry: false });
    if (s === undefined) throw new IncorrectInputError(`${path} is absent. The command needs ${POLICY} and ${TABLE}`);
    if (i < parts.length ? !s.isDirectory() : !s.isFile()) throw new IncorrectInputError(`${part} is a link, or not a ${i < parts.length ? "folder" : "file"}`);
    if (i === parts.length && s.size > MAX_BYTES) throw new IncorrectInputError(`${path} is too large`);
  }
  return readFileSync(join(root, path), "utf8");
}

function incorrect<T>(next: () => T): T {
  try {
    return next();
  } catch (e) {
    throw e instanceof ConfigurationError ? new IncorrectInputError(e.message) : e;
  }
}

function show(io: Output, kind: string, all: readonly CaseOutcome[]): void {
  for (const c of all) io.out(printable(`${c.passed ? "passed" : "FAILED"}: ${kind}: ${c.name}: expected ${c.expected}, result ${c.result.decision} (${c.result.rule_id})`));
}

function logFile(): string {
  const state = process.env["XDG_STATE_HOME"];
  return join(state !== undefined && isAbsolute(state) ? state : join(homedir(), ".local/state"), "runotter/log.db");
}

export const policy: CommandGroup = {
  usage: USAGE,
  commands: {
    "policy test"(args, io) {
      if (parse(args, {}).positionals.length > 0) throw new IncorrectInputError("policy test has no arguments");
      const root = locateRepository(process.cwd()).worktree;
      if (root === undefined) throw new IncorrectInputError("this repository has no working files");
      const { baseline, cases, warnings } = incorrect(() => runPolicyTests([readLayer(readFile(root, POLICY), "repository", POLICY)], readPolicyTests(readFile(root, TABLE), TABLE)));
      show(io, "baseline", baseline);
      show(io, "case", cases);
      for (const w of warnings) io.out(printable(`warning: ${w}`));
      const failed = [...baseline, ...cases].filter((c) => !c.passed).length;
      io.out(`${cases.length} cases of the table and ${baseline.length} cases of the baseline: ${failed} failed`);
      return Promise.resolve(failed === 0 ? 0 : 1);
    },

    async "policy replay"(args, io) {
      const [file, ...more] = parse(args, {}).positionals;
      if (file === undefined || more.length > 0) throw new IncorrectInputError("give exactly one policy file");
      const path = resolve(file), s = statSync(path, { throwIfNoEntry: false });
      if (s?.isFile() !== true || s.size > MAX_BYTES) throw new IncorrectInputError(`${file} is absent, is not a file, or is too large`);
      const proposal = incorrect(() => readLayer(readFileSync(path, "utf8"), "repository", file));
      const org = incorrect(() => readOrganization(join(homedir(), ".harness")));
      const log = logFile();
      // To open the log makes an empty one. This command must not do that.
      if (lstatSync(log, { throwIfNoEntry: false }) === undefined) throw new IncorrectInputError(`there are no recorded actions: ${log} is absent`);
      const storage = openStorage(log, new Redactor());
      let compared = 0, differences = 0, failed = 0;
      try {
        const runs = await storage.listRuns(org.org);
        for (const run of runs) {
          try {
            const r = replayPolicy(await storage.readRun(org.org, run), proposal);
            compared += r.compared;
            differences += r.differences.length;
            for (const d of r.differences)
              io.out(printable(`${run} (${r.repository}) event ${d.seq}: ${d.action} ${d.target}: ${d.recorded.decision} (${d.recorded.rule_id}) -> ${d.proposed.decision} (${d.proposed.rule_id})`));
            if (r.kept > 0) io.out(printable(`${run}: ${r.kept} decisions of the baseline or of a revocation stay as recorded`));
            if (r.unknown > 0) io.out(printable(`${run}: ${r.unknown} actions have no decision of the policy and were not compared`));
          } catch (e) {
            failed++;
            io.err(printable(`${run}: the run cannot be read: ${e instanceof Error ? e.message : String(e)}`));
          }
        }
        io.out(`${runs.length} runs, ${compared} decisions compared, ${differences} different, ${failed} runs not read`);
      } finally {
        storage.close();
      }
      return failed === 0 ? 0 : 1;
    },
  },
};
