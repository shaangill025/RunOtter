// @req VER-1, VER-2, VER-3, VER-4, VER-12, VER-13, VER-18, RUN-7, RUN-13, RUN-14, RUN-36, POL-17, POL-22, REPO-3, REPO-12
import { randomBytes } from "node:crypto";
import {
  type ChecksFile, type CompiledNetwork, type EvidenceItem, type EvidencePort, type ExecResult, type Feedback, type Inspection, PROTECTED_PATHS, type Payload, type Proof, type RecordResult,
  SANDBOX_VERIFY, SANDBOX_WORKSPACE, type SandboxPort, type VerificationInput, type VerificationPort, effectiveNetwork, isProtectedPath, redGreenProves,
} from "@harness/contracts";
import { isInModule } from "../checks-file.ts";
import { IncorrectInputError } from "../errors.ts";
import { type PrivateGit, isFile } from "../private-git.ts";
import { type Entries, archiveOfEntries, archiveOfScripts, maskOf, maskedPaths, openCommits, readRunChecks, runCheckErrors, withFile } from "./commit.ts";
import { inspectCandidate } from "./inspection.ts";
import { type OutputFiles, readOutputFiles } from "./output-files.ts";
import { type CommandRecord, CUT_BYTES, MAX_STREAM_BYTES, Recorder } from "./records.ts";
import { repairFeedback } from "./repair.ts";
import { type TestResult, readVitestReport } from "./report.ts";

export interface ContainerVerificationOptions {
  readonly sandbox: SandboxPort;
  readonly evidence: EvidencePort;
  /** Values that no output can contain, for example the keys that the harness knows now. */
  readonly secrets?: () => readonly string[];
}

/** The signal stopped the work. This is not a result. */
class Aborted extends Error {}

interface Planned {
  readonly check_id: string;
  readonly run: readonly string[];
  readonly exit: number;
  readonly seconds: number;
  readonly type: "check" | "verify";
  /** The first criterion that this verify script shows. */
  readonly criterion?: number;
}

/** The data of one call of `verify`. */
interface Work {
  readonly input: VerificationInput;
  readonly git: PrivateGit;
  readonly checks: ChecksFile;
  readonly target: Entries;
  readonly candidate: Entries;
  readonly network: CompiledNetwork;
  readonly recorder: Recorder;
  readonly record: RecordResult;
  readonly signal: AbortSignal;
  /** The IDs with a result, also from before a crash. */
  readonly recorded: Set<string>;
}

type Side = "candidate" | "target";
interface SideResult {
  readonly test: TestResult;
  readonly record: Omit<CommandRecord, "output">;
  readonly output: Buffer;
}
interface Script {
  readonly planned: Planned;
  readonly result: ExecResult;
  readonly folder: string;
}

/** The time for the work of the harness in a container, in addition to the time limits of the commands. */
const EXTRA_SECONDS = 900;
/** The root folder of the evidence of the scripts. The harness adds a name that no earlier command can know. */
const EVIDENCE_FOLDER = ".harness-evidence-";

const secondsOf = (commands: readonly { readonly seconds: number }[]) => commands.reduce((sum, c) => sum + c.seconds, EXTRA_SECONDS);

/**
 * The verification of a candidate commit in new containers (VER-1). The harness starts each command, and records its end,
 * its time, and its output from outside.
 *
 * What it does not show: the code of the commit operates in the same container as the checks, so it can change a file that a
 * later check of this container reads, or the evidence files of an earlier script, and it can end with code 0 after a failure. Each result thus has the origin
 * `candidate`. A proof has its own containers, so no check can change its files.
 */
export class ContainerVerification implements VerificationPort {
  readonly #options: ContainerVerificationOptions;

  constructor(options: ContainerVerificationOptions) {
    this.#options = options;
  }

  inspect(input: Parameters<VerificationPort["inspect"]>[0]): Promise<Inspection> {
    return inspectCandidate(input);
  }

  repairInput(input: Parameters<VerificationPort["repairInput"]>[0]): Promise<readonly Feedback[]> {
    return repairFeedback(this.#options.evidence, input, this.#options.secrets?.() ?? []);
  }

  async verify(input: VerificationInput, record: RecordResult, signal: AbortSignal): ReturnType<VerificationPort["verify"]> {
    const { run, candidate_sha } = input;
    const git = await openCommits(input.git_folder, [run.target_commit, candidate_sha]);
    const checks = await readRunChecks(git, run.target_commit);
    const errors = runCheckErrors(checks, input.task);
    if (errors.length > 0) throw new IncorrectInputError(`the run cannot use the checks of the target commit: ${errors.join("; ")}`);
    const changed = (await git.changes(run.target_commit, candidate_sha)).map((c) => c.path);
    // The caller must inspect first. A commit with such a change must not operate, also if the caller has an error.
    const wrong = changed.filter(isProtectedPath);
    if (wrong.length > 0) throw new IncorrectInputError(`the candidate commit changes a protected path: ${wrong.slice(0, 5).join(", ")}`);

    const candidate = await git.entries(candidate_sha), masked_paths = maskedPaths(candidate);
    const w: Work = {
      input, git, checks, candidate, target: await git.entries(run.target_commit), network: effectiveNetwork(input.policy.network, input.revocations),
      recorder: new Recorder(this.#options.evidence, run, candidate_sha, () => this.#options.secrets?.() ?? []), record, signal, recorded: new Set(input.done),
    };
    try {
      const left = plan(checks, changed, input).filter((p) => !w.recorded.has(p.check_id));
      // A setup command with no result needs a container too. Without its result, the verification is not complete.
      if (left.length > 0 || checks.setup.some((s) => !w.recorded.has(`setup-${s.id}`))) await this.#runChecks(w, left);
      for (const [n, { proof }] of input.task.criteria.entries())
        if ((proof.type === "red-green" || proof.type === "test") && !w.recorded.has(`proof-${n}`)) await this.#prove(w, n, proof);
      return { complete: true, masked_paths };
    } catch (e) {
      if (e instanceof Aborted) return { complete: false, masked_paths };
      throw e;
    }
  }

  // The checks and the verify scripts.

  /** One container for all checks, because a check can need the files of an earlier one, for example a build. */
  async #runChecks(w: Work, planned: readonly Planned[]): Promise<void> {
    const queue = [...planned];
    do {
      const scripts: Script[] = [];
      const withScripts = queue.some((p) => p.type === "verify");
      await this.#inContainer(w, { files: w.candidate, seconds: secondsOf([...w.checks.setup, ...queue]), withScripts }, async (box) => {
        const problem = await this.#setUp(w, box, true);
        if (problem !== undefined) {
          for (const p of queue.splice(0)) await this.#recordCheck(w, p, undefined, { note: `The command did not start: ${problem}` });
          return;
        }
        for (let isFirst = true; ; isFirst = false) {
          const [p] = queue;
          if (p === undefined) break;
          const folder = p.type === "verify" ? `${EVIDENCE_FOLDER}${randomBytes(12).toString("hex")}` : undefined;
          const result = await this.#execute(w, box, folder === undefined ? p.run : withEvidenceFolder(p.run, folder), p.seconds);
          // An earlier command stopped the container, for example at the disk limit. This command gets a new one. It is
          // the first there, so each container gives one result or more, and the loop ends.
          if (result === undefined && !isFirst) break;
          queue.shift();
          if (folder !== undefined && result?.end === "exited") scripts.push({ planned: p, result, folder });
          else await this.#recordCheck(w, p, result);
        }
        await this.#finishScripts(w, box, scripts);
      });
    } while (queue.length > 0);
  }

  /** A script has its result only now: the harness copies files only from a stopped container (VER-12). */
  async #finishScripts(w: Work, box: string, scripts: readonly Script[]): Promise<void> {
    if (scripts.length === 0) return;
    const files = await this.#outputFiles(w, box, scripts.map((s) => s.folder));
    for (const { planned, result, folder } of scripts) await this.#recordCheck(w, planned, result, { files: files.get(folder) ?? { files: [], problem: "the files are not known" } });
  }

  async #outputFiles(w: Work, box: string, folders: readonly string[]): Promise<Map<string, OutputFiles>> {
    const { sandbox } = this.#options;
    const stopped = await sandbox.stop(box);
    if (!stopped.ok) throw new Error(`the container of the verification did not stop: ${stopped.reason}`);
    const copy = await sandbox.copyOut(box, w.signal);
    if (!copy.ok && copy.reason === "aborted") throw new Aborted();
    if (!copy.ok) throw new Error(`the files of the verification are not available: ${copy.reason}`);
    try {
      return await readOutputFiles(copy.archive, folders);
    } catch (e) {
      stopIfAborted(w.signal);
      // The archive names a bad entry with `refused`. An error can come from the daemon or the disk, so nothing is known
      // about the scripts, and they get no result. Some errors of the content come here too: the port gives them no type.
      throw new Error("the harness cannot read the files of the verification", { cause: e });
    }
  }

  async #recordCheck(w: Work, p: Planned, result: ExecResult | undefined, { note, files }: { note?: string; files?: OutputFiles } = {}): Promise<void> {
    const { recorder } = w, given = w.checks.env;
    const end = result?.end === "exited" && result.exit_code === undefined ? "container-lost" : result?.end ?? (note === undefined ? "container-lost" : "not-started");
    const exit_code = end === "exited" ? result?.exit_code : undefined;
    const passed = end === "exited" && exit_code === p.exit && files?.problem === undefined;
    const notes = [
      note, files?.problem === undefined ? undefined : `The harness refused the evidence files: ${files.problem}.`,
      // The container has no variable of the host (SBX-2).
      !passed && given.length > 0 ? `The container does not have these variables of checks.yaml: ${given.join(", ")}.` : undefined,
    ].filter((n) => n !== undefined).map((n) => recorder.hideText(n)).join(" ");
    const output = await recorder.keep(result === undefined ? Buffer.from(notes) : recorder.outputOf(result), "text/plain", p.criterion);
    const kept: { name: string; item: EvidenceItem }[] = [];
    for (const f of files?.files ?? []) kept.push({ name: recorder.hideText(f.name), item: await recorder.keep(recorder.hide(f.content), "application/octet-stream", p.criterion) });
    const duration_ms = durationOf(result);
    const detail = await recorder.keepRecord({
      check_id: p.check_id,
      commands: [{
        command: p.run, end, ...(exit_code !== undefined && { exit_code }), expected_exit: p.exit, ...(result && { started_at: result.started_at }), duration_ms, truncated: result?.truncated ?? false,
        output: output.id, ...(notes !== "" && { note: notes }),
      }],
      files: kept.map(({ name, item }) => ({ name, evidence: item.id })),
    }, p.criterion);
    await this.#record(w, {
      check_id: p.check_id, candidate_sha: w.input.candidate_sha, result: passed ? "passed" : "failed",
      // The hash of the stored output, so that a person can compare them. A hash of the bytes before could show a short secret.
      source: { type: "check", end, ...(exit_code !== undefined && { exit_code }), duration_ms, output_hash: output.content_hash },
    }, [output, detail, ...kept.map((k) => k.item)]);
  }

  async #record(w: Work, result: Payload<"check.result">, evidence: readonly EvidenceItem[]): Promise<void> {
    await w.record(result, evidence);
    w.recorded.add(result.check_id);
  }

  // Proofs.

  /** One new container for each side. No check operated in it, so no check can change its files. */
  async #prove(w: Work, n: number, proof: Extract<Proof, { type: "red-green" | "test" }>): Promise<void> {
    const { recorder, candidate } = w, names = (all: readonly string[]) => all.slice(0, 20).map((x) => recorder.quote(x)).join(", "), entry = candidate.get(proof.test);
    let target: SideResult | undefined, own: SideResult;
    if (!isFile(entry)) {
      own = notTested("candidate", `The candidate commit has no file ${proof.test}.`);
      target = notTested("target", own.record.note ?? "");
    } else {
      if (proof.type === "red-green") target = await this.#test(w, "target", withFile(w.target, proof.test, entry), proof.test, entry.sha);
      own = await this.#test(w, "candidate", candidate, proof.test, entry.sha);
      const lost = target?.test.red.filter((name) => !own.test.green.has(name)) ?? [];
      // The test that shows the bug must be the test that passes. If it is left out, a different test must not replace it.
      if (own.test.end === "passed" && lost.length > 0) own = refused(own, `these tests failed on the target commit, and they did not pass here: ${names(lost)}`);
      if (own.test.end === "passed" && own.test.skipped.length > 0) {
        const note = `these tests of the file have no result: ${names(own.test.skipped)}`;
        // A red-green proof knows its test. Here, a test with no result can be the one that shows the criterion.
        own = proof.type === "test" ? refused(own, note) : { ...own, record: { ...own.record, note } };
      }
    }
    const sides = [...(proof.type === "red-green" && target !== undefined ? [target] : []), own];
    const outputs: EvidenceItem[] = [], commands: CommandRecord[] = [];
    for (const s of sides) {
      const item = await recorder.keep(s.output, "text/plain", n);
      outputs.push(item);
      commands.push({ ...s.record, ...(s.record.note !== undefined && { note: recorder.hideText(s.record.note) }), output: item.id });
    }
    const detail = await recorder.keepRecord({ check_id: `proof-${n}`, commands, files: [] }, n);
    const candidate_end = own.test.end, target_end = proof.type === "red-green" ? target?.test.end ?? "other-error" : undefined;
    const passed = target_end === undefined ? candidate_end === "passed" : redGreenProves(target_end, candidate_end);
    await this.#record(w, {
      check_id: `proof-${n}`, candidate_sha: w.input.candidate_sha, result: passed ? "passed" : "failed",
      // The record contains the ID of the output of each side.
      source: { type: "proof", criterion: n, proof_type: proof.type, candidate_end, ...(target_end !== undefined && { target_end }), output_hash: detail.content_hash },
    }, [...outputs, detail]);
  }

  async #test(w: Work, side: Side, files: Entries, path: string, sha: string): Promise<SideResult> {
    const [command] = w.checks.proofs;
    if (command === undefined) throw new Error("there is no command for a proof");
    // The full path cannot look like an option of the command.
    const file = `${SANDBOX_WORKSPACE}/${path}`, run = [...command.run, file];
    return this.#inContainer(w, { files, seconds: secondsOf([...w.checks.setup, command]), withScripts: false }, async (box) => {
      const problem = await this.#setUp(w, box, false);
      if (problem !== undefined) return notTested(side, `The test did not start: ${problem}`, run);
      if (w.checks.setup.length > 0 && !(await this.#isUnchanged(w, box, file, maskOf(path) === undefined ? await w.git.blob(sha) : Buffer.alloc(0))))
        return notTested(side, "The test did not start: a setup command changed the file of the test, so it is not the file of the candidate commit.", run);
      const result = await this.#execute(w, box, run, command.seconds);
      const { end = "container-lost", exit_code } = result ?? {};
      const test: TestResult = result === undefined || end !== "exited" || exit_code === undefined ? { end: "other-error", note: `the command ended with: ${end}`, red: [], green: new Set(), skipped: [] }
        : result.truncated ? { end: "other-error", note: "the output is too large, so the report is not complete", red: [], green: new Set(), skipped: [] }
        : readVitestReport(result.stdout, exit_code, file, (text, max) => w.recorder.quote(text, max));
      return {
        test, output: result === undefined ? Buffer.alloc(0) : w.recorder.outputOf(result),
        record: {
          side, command: run, end, ...(exit_code !== undefined && { exit_code }), test_end: test.end, ...(result && { started_at: result.started_at }), duration_ms: durationOf(result),
          truncated: result?.truncated ?? false, ...(test.note !== undefined && { note: test.note }),
        },
      };
    });
  }

  /** `setup` executes code of the commit. After it, no process of it operates, so the file stays as it is here until the test starts. */
  async #isUnchanged(w: Work, box: string, file: string, content: Uint8Array): Promise<boolean> {
    const r = await this.#execute(w, box, ["cat", file], 60, content.length + 1);
    return r?.end === "exited" && r.exit_code === 0 && Buffer.from(r.stdout).equals(content);
  }

  // Containers.

  async #inContainer<T>(w: Work, spec: { files: Entries; seconds: number; withScripts: boolean }, work: (box: string) => Promise<T>): Promise<T> {
    const { sandbox } = this.#options, { input, git, network, signal } = w;
    const { image, ...limits } = input.policy.sandbox;
    const created = await sandbox.create({
      run_id: input.run.run_id, purpose: "verification", candidate_sha: input.candidate_sha, image, writable: true, read_only_paths: [...PROTECTED_PATHS],
      // The archive has no content of an excluded file. A mask would add nothing, and a link at such a path would then refuse the start.
      masked_paths: [],
      hosts: w.checks.setup.length > 0 ? network.hosts : network.check_hosts, limits: { ...limits, seconds: spec.seconds },
    }, signal);
    if (!created.ok) throw created.reason === "aborted" ? new Aborted() : new Error(`the container of the verification did not start: ${created.reason}`);
    const box = created.container_id;
    let result: T;
    try {
      for (const [files, place] of [[archiveOfEntries(git, spec.files), "worktree"], ...(spec.withScripts ? [[archiveOfScripts(git, w.target), "verify"] as const] : [])] as const) {
        const copied = await sandbox.copyIn(box, files, signal, place);
        if (!copied.ok) throw copied.reason === "aborted" ? new Aborted() : new Error(`the container of the verification refused the files: ${copied.reason}`);
      }
      result = await work(box);
    } catch (e) {
      try {
        await sandbox.remove(box);
      } catch (e2) {
        throw new AggregateError([e, e2], `the verification stopped, and its container ${box} stays`);
      }
      throw e;
    }
    await sandbox.remove(box);
    return result;
  }

  /** Gives the cause if one command failed. After a good end, the network has only the hosts for checks, or none (VER-3). */
  async #setUp(w: Work, box: string, isRecorded: boolean): Promise<string | undefined> {
    for (const s of w.checks.setup) {
      const planned: Planned = { check_id: `setup-${s.id}`, run: s.run, seconds: s.seconds, exit: 0, type: "check" };
      const result = await this.#execute(w, box, s.run, s.seconds);
      // After a crash, the setup operates again in the new container, but the log has its result already.
      if (isRecorded && !w.recorded.has(planned.check_id)) await this.#recordCheck(w, planned, result);
      if (result?.end !== "exited" || result.exit_code !== 0) {
        const output = result === undefined ? "" : ` Its output ends with: ${w.recorder.quote(w.recorder.outputOf(result).toString("utf8").slice(-2000), 2000)}.`;
        return `the setup command ${s.id} ended with ${result?.end ?? "container-lost"}${result?.exit_code === undefined ? "" : `, code ${result.exit_code}`}.${output}`;
      }
    }
    const closed = await this.#options.sandbox.setNetwork(box, w.network.check_hosts);
    if (!closed.ok && closed.reason === "stopped") return "the container stopped before the first check";
    if (!closed.ok) throw new Error(`the network of the verification did not change: ${closed.reason}`);
    return undefined;
  }

  /** `undefined`: the container stopped before the command. After each command, no process of it operates. */
  async #execute(w: Work, box: string, command: readonly string[], seconds: number, max = MAX_STREAM_BYTES + CUT_BYTES): Promise<ExecResult | undefined> {
    const { sandbox } = this.#options, [program = "", ...rest] = command;
    const r = await sandbox.exec(box, { command: [program, ...rest], timeout_ms: seconds * 1000, max_output_bytes: max }, w.signal);
    if (!r.ok) {
      if (r.reason === "aborted") throw new Aborted();
      if (r.reason !== "stopped") throw new Error(`the container of the verification refused a command: ${r.reason}`);
      return undefined;
    }
    const ended = await sandbox.endProcesses(box);
    if (!ended.ok && ended.reason !== "stopped") throw new Error(`the processes of the verification did not end: ${ended.reason}`);
    return r.result;
  }
}

/** A function, because the signal can change during each wait. */
function stopIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Aborted();
}
const durationOf = (r: ExecResult | undefined) => Math.max(0, Math.round(r?.duration_ms ?? 0));

function notTested(side: Side, note: string, command: readonly string[] = []): SideResult {
  return { test: { end: "other-error", note, red: [], green: new Set(), skipped: [] }, output: Buffer.alloc(0), record: { side, command, end: "not-started", test_end: "other-error", duration_ms: 0, truncated: false, note } };
}
const refused = (s: SideResult, note: string): SideResult => ({ ...s, test: { ...s.test, end: "other-error", note }, record: { ...s.record, test_end: "other-error", note } });

/** The port has no variables for a command. `env` and `sh` are in each image of the sandbox. No word of the command goes through the shell. */
const withEvidenceFolder = (run: readonly string[], folder: string): string[] =>
  ["env", `HARNESS_EVIDENCE_DIR=${SANDBOX_WORKSPACE}/${folder}`, "sh", "-c", 'mkdir -m 700 "$HARNESS_EVIDENCE_DIR" && exec "$@"', "sh", ...run];

/** The checks of the root and of each changed module, and then the scripts. A script that a criterion names always operates. */
function plan(checks: ChecksFile, changed: readonly string[], { task }: VerificationInput): Planned[] {
  const isChanged = (m: ChecksFile["modules"][number]) => changed.some((p) => isInModule(m, p));
  const criterionOf = (id: string) => {
    const n = task.criteria.findIndex(({ proof }) => proof.type === "verify" && proof.script === id);
    return n < 0 ? undefined : n;
  };
  const check = (c: ChecksFile["checks"][number]): Planned => ({ check_id: c.id, run: c.run, exit: c.exit, seconds: c.seconds, type: "check" });
  const script = (s: ChecksFile["verify"][number]): Planned => {
    const criterion = criterionOf(s.id);
    return { check_id: `verify-${s.id}`, run: [...s.run, `${SANDBOX_VERIFY}/${s.script}`], exit: 0, seconds: s.seconds, type: "verify", ...(criterion !== undefined && { criterion }) };
  };
  return [
    ...checks.checks.map(check), ...checks.modules.filter(isChanged).flatMap((m) => m.checks.map(check)),
    ...checks.verify.map(script), ...checks.modules.flatMap((m) => m.verify.filter((s) => isChanged(m) || criterionOf(s.id) !== undefined).map(script)),
  ];
}
