// @req VER-2, VER-3, VER-8, VER-13, VER-14, VER-15, VER-16, VER-17, VER-18, VER-19, VER-23, REPO-3, REPO-7, REPO-10, REPO-12
import { constants, chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  type ChecksFile, type CommandResult, type Condition, EXECUTION_BASES, type EvidenceItem, type ExecutionBasis, VERIFY_EXIT,
  type VerifyReport, verifyReportFormat, verifyResult,
} from "@harness/contracts";
import {
  type BaseOption, CHECKS_PATH, VERIFY_FOLDER, FileEvidenceStore, GitReader, IncorrectInputError, findBase,
  hideSecrets, inspect, runCommand, isInModule, readChecks,
} from "@harness/verification";
import { type CommandEnvironment, commandEnvironment, evidenceFolder, searchPath } from "./environment.ts";

/** The arguments of the command. The caller must take them only from the command line (VER-14, VER-15). */
export interface VerifyArguments {
  readonly repository: string;
  readonly commit: string;
  readonly base?: string;
  readonly target?: string;
  readonly accept?: string;
  readonly decisionRef?: string;
  readonly executeOnHost?: string;
  readonly basis?: string;
  readonly evidence?: string;
  readonly toolPaths?: readonly string[];
}

export interface VerifyOutcome {
  readonly report: VerifyReport;
  readonly reportFile: string;
}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const isBasis = (b: string | undefined): b is ExecutionBasis => EXECUTION_BASES.some((x) => x === b);

/** Examines the arguments before all other work. */
export function checkArguments(a: VerifyArguments): { base: BaseOption; basis: ExecutionBasis | undefined } {
  const stop = (message: string): never => { throw new IncorrectInputError(message); };
  for (const [name, sha] of [["the commit", a.commit], ["--base", a.base], ["--accept", a.accept], ["--execute-on-host", a.executeOnHost]] as const)
    if (sha !== undefined && !FULL_SHA.test(sha)) stop(`${name} needs a full SHA, with small letters`);
  if (a.accept !== undefined && a.accept !== a.commit) stop("the SHA of --accept is not the examined commit");
  if (a.executeOnHost !== undefined && a.executeOnHost !== a.commit) stop("the SHA of --execute-on-host is not the examined commit");
  if ((a.accept === undefined) !== (a.decisionRef === undefined)) stop("--accept and --decision-ref are necessary together");
  if (a.decisionRef?.trim() === "") stop("--decision-ref is empty");
  if ((a.executeOnHost === undefined) !== (a.basis === undefined)) stop("--execute-on-host and --basis are necessary together");
  if (a.basis !== undefined && !isBasis(a.basis)) stop(`--basis must be one of ${EXECUTION_BASES.join(", ")}`);
  if (a.base !== undefined && a.target !== undefined) stop("--base and --target cannot be together");
  return {
    base: a.base !== undefined ? { base: a.base } : a.target !== undefined ? { target: a.target } : undefined,
    basis: isBasis(a.basis) ? a.basis : undefined,
  };
}

const LIMITS = {
  always: [
    "The harness reads the target branch and its newest commit from this repository. A person or a program that changed the folder .git could select a different commit. Compare the SHA of the rules commit with the Git host (VER-20).",
    "The list of secret patterns is not complete. The evidence can contain a secret (VER-11).",
    "The harness counts the tests in each test file. This is an estimate. It does not find a weaker assertion, a test that other code removes, or each unusual form (RUN-8).",
  ],
  proofs: "The harness did not execute the commands of proofs in checks.yaml. Only a run uses them (RUN-14).",
  accepted: "The harness did not examine who made the decision. A full SHA does not show that a person gave a permission (VER-15).",
  host: [
    "The code operated on this computer with all permissions of the user. M1 gives no isolation (VER-14).",
    "The code could change each result, this report, and the evidence, also the items with the origin harness. This is not an independent verification (VER-12).",
    "The harness did not examine the basis of the execution. A full SHA does not show that a person gave a permission (VER-14).",
    "The network was on (VER-3).",
  ],
  candidate: "The commit defined its own checks. No independent check operated (VER-19).",
};

export async function verifyCommit(a: VerifyArguments, env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<VerifyOutcome> {
  const { base: option, basis } = checkArguments(a);
  const started = new Date().toISOString();
  const git = await GitReader.open(a.repository);
  try {
    const store = new FileEvidenceStore(evidenceFolder(a.evidence, git.at, env));
    const path = searchPath(a.toolPaths ?? [], git.at);
    const base = await findBase(git, a.commit, option);
    const independent = await readChecks(git, base.rulesCommit);
    const checks = independent ?? (await readChecks(git, a.commit));
    if (checks === undefined) throw new IncorrectInputError(`neither the rules commit nor the commit has ${CHECKS_PATH}`);

    const changes = await git.changes(base.diffBase, a.commit);
    const conditions: Condition[] = await inspect(git, a.commit, changes, checks.test_files);
    if (independent === undefined) conditions.push({ kind: "no-independent-checks", path: CHECKS_PATH, detail: "the rules commit does not contain this file" });

    const runId = `verify-${a.commit.slice(0, 12)}-${started.replaceAll(/[-:.]/g, "")}`;
    const evidence: VerifyReport["evidence"] = [];
    const keep: Keep = async (item, content) => {
      const id = `ev-${evidence.length + 1}`;
      const r = await store.put({
        id, org_id: "local", scope: "run", team_id: "local", run_id: runId, candidate_sha: a.commit, media_type: item.type,
        origin: item.origin, environment: item.environment, created_at: new Date().toISOString(),
      }, content);
      if (!r.ok) throw new Error(`the evidence store refused the item ${id}: ${r.reason}`);
      evidence.push({ id, origin: item.origin, environment: item.environment, ...(item.name === undefined ? {} : { name: hideSecrets(Buffer.from(item.name)).toString("utf8") }) });
      return id;
    };
    const changed = changes.map((c) => ({ path: c.path, change: c.change }));
    await keep({ type: "application/json", origin: "harness", environment: "none", name: "static inspection" }, hideSecrets(Buffer.from(JSON.stringify({ changed, conditions }, null, 2))));

    const facts = {
      conditions,
      ...(a.accept === undefined || a.decisionRef === undefined ? {} : { accepted: { decision_ref: a.decisionRef, necessary: conditions.length > 0 } }),
      checks_source: independent === undefined ? ("candidate" as const) : ("rules-commit" as const),
      commands: [] as CommandResult[],
    };
    const limits = [...LIMITS.always, ...(checks.proofs.length > 0 ? [LIMITS.proofs] : []), ...(facts.accepted === undefined ? [] : [LIMITS.accepted]), ...(independent === undefined ? [LIMITS.candidate] : [])];
    let execution: VerifyReport["execution"];
    if (basis !== undefined && verifyResult(facts) !== "decision-required") {
      const done = await execute({ git, commit: a.commit, scripts: independent === undefined ? a.commit : base.rulesCommit, checks, changed, path, env, keep, signal });
      facts.commands = done.commands;
      execution = { environment: "host", basis, path, variables: done.variables };
      limits.push(...LIMITS.host, ...done.notes);
    }
    const result = verifyResult({ ...facts, ...(execution === undefined ? {} : { execution }) });
    const report = verifyReportFormat.write({
      schema_version: 1, run_id: runId, commit: a.commit, diff_base: base.diffBase, rules_commit: base.rulesCommit, base_source: base.source,
      changed_paths: changed, ...facts, ...(execution === undefined ? {} : { execution }), evidence, limits,
      result, exit_code: VERIFY_EXIT[result], started_at: started, finished_at: new Date().toISOString(),
    });
    const reportFile = join(store.runFolder("local", runId), "report.json");
    writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    return { report, reportFile };
  } finally {
    git.close();
  }
}

type Keep = (item: Pick<EvidenceItem, "origin" | "environment"> & { type: string; name?: string }, content: Uint8Array) => Promise<string>;

interface Execution {
  readonly git: GitReader;
  readonly commit: string;
  /** The commit that gives the verify scripts. */
  readonly scripts: string;
  readonly checks: ChecksFile;
  readonly changed: readonly { path: string }[];
  readonly path: string[];
  readonly env: NodeJS.ProcessEnv;
  readonly keep: Keep;
  readonly signal: AbortSignal | undefined;
}

type Planned = Pick<CommandResult, "id" | "type" | "module" | "run"> & { exit: number; seconds: number; evidenceFolder?: string };

async function execute(x: Execution): Promise<{ commands: CommandResult[]; variables: string[]; notes: string[] }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-verify-")));
  const at = (name: string) => join(root, name);
  const notes: string[] = [];
  let done: { commands: CommandResult[]; variables: string[] };
  try {
    await x.git.checkout(x.commit, at("checkout"));
    for (const d of ["home", "tmp", "evidence"]) mkdirSync(at(d), { mode: 0o700 });
    const environment = commandEnvironment(x.checks, { path: x.path, home: at("home"), tmp: at("tmp") }, x.env);
    const planned = plan(x.checks, x.changed, at("scripts"), at("evidence"));
    if (planned.some((p) => p.type === "verify")) await x.git.checkout(x.scripts, at("scripts"), VERIFY_FOLDER);

    const commands: CommandResult[] = [];
    let setupFailed = false;
    for (const p of planned) {
      if (x.signal?.aborted === true) throw new Error("the verification was stopped");
      const result = setupFailed
        ? { ...describeCommand(p), status: "not-run" as const, duration_ms: 0, evidence: [], detail: "a setup command failed" }
        : await runPlanned(p, at("checkout"), environment, x);
      commands.push(result);
      if (p.type === "setup" && result.status !== "passed") setupFailed = true;
    }
    done = { commands, variables: [...Object.keys(environment.variables), ...(planned.some((p) => p.type === "verify") ? ["HARNESS_EVIDENCE_DIR"] : [])].sort() };
  } finally {
    if (!removeAll(root)) notes.push(`The harness could not remove the temporary folder ${root}.`);
  }
  if (x.signal?.aborted === true) throw new Error("the verification was stopped");
  return { ...done, notes };
}

/** Setup, root checks, and checks of the changed modules, then the scripts. No option can remove one. */
function plan(checks: ChecksFile, changed: readonly { path: string }[], scripts: string, evidence: string): Planned[] {
  const modules = checks.modules.filter((m) => changed.some((c) => isInModule(m, c.path)));
  const script = (s: ChecksFile["verify"][number], n: number, module?: string): Planned => ({
    id: s.id, type: "verify", run: [...s.run, join(scripts, s.script)], exit: 0, seconds: s.seconds,
    evidenceFolder: join(evidence, String(n)), ...(module === undefined ? {} : { module }),
  });
  const list = [...checks.verify.map((s) => ({ s, module: undefined })), ...modules.flatMap((m) => m.verify.map((s) => ({ s, module: m.name })))];
  return [
    ...checks.setup.map((c): Planned => ({ ...c, type: "setup", exit: 0 })),
    ...checks.checks.map((c): Planned => ({ ...c, type: "check" })),
    ...modules.flatMap((m) => m.checks.map((c): Planned => ({ ...c, type: "check", module: m.name }))),
    ...list.map(({ s, module }, n) => script(s, n, module)),
  ];
}

const describeCommand = (p: Planned) => ({ id: p.id, type: p.type, run: p.run, expected_exit: p.exit, ...(p.module === undefined ? {} : { module: p.module }) });

async function runPlanned(p: Planned, cwd: string, environment: CommandEnvironment, x: Execution): Promise<CommandResult> {
  const env: Record<string, string> = { ...environment.variables };
  if (p.evidenceFolder !== undefined) {
    mkdirSync(p.evidenceFolder, { mode: 0o700 });
    env["HARNESS_EVIDENCE_DIR"] = p.evidenceFolder;
  }
  const r = await runCommand({ run: p.run, cwd, env, seconds: p.seconds, ...(x.signal === undefined ? {} : { signal: x.signal }) });
  // Code on the host could change each file, so all of this has the origin candidate (VER-13).
  const from = { origin: "candidate", environment: "host" } as const;
  const evidence = [await x.keep({ type: "text/plain", ...from, name: `output of ${p.id}` }, hideSecrets(r.output, environment.secrets))];
  const details = r.detail === undefined ? [] : [r.detail];
  if (r.truncated) details.push("the output is cut");
  const kept = p.evidenceFolder === undefined ? { files: [], omitted: [] } : collect(p.evidenceFolder);
  if (kept === undefined) details.push("the command removed its evidence folder");
  else {
    for (const f of kept.files) evidence.push(await x.keep({ type: "application/octet-stream", ...from, name: `${p.id}: ${hideSecrets(Buffer.from(f.name), environment.secrets).toString("utf8")}` }, hideSecrets(f.content, environment.secrets)));
    if (kept.omitted.length > 0) details.push(`not kept, because it is not a file or is above the limit: ${kept.omitted.slice(0, 20).join(", ")}`);
  }
  const status = r.ended === "exit" ? (r.exit === p.exit && kept !== undefined ? "passed" : "failed") : r.ended === "signal" ? "failed" : r.ended;
  return {
    ...describeCommand(p), status, duration_ms: r.durationMs, evidence,
    ...(r.exit === undefined ? {} : { exit: r.exit }), ...(details.length === 0 ? {} : { detail: hideSecrets(Buffer.from(details.join("; ")), environment.secrets).toString("utf8") }),
  };
}

const MAX_FILES = 200;
const MAX_FILE_BYTES = 20 * 1024 * 1024;

/**
 * The normal files of a folder. It opens no link and enters no link, so a script cannot store a file of the user as
 * evidence by accident. Undefined if the script removed the folder.
 */
function collect(folder: string): { files: { name: string; content: Buffer }[]; omitted: string[] } | undefined {
  const files: { name: string; content: Buffer }[] = [];
  const omitted: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(dir, e.name);
      let fd: number | undefined;
      try {
        if (e.isDirectory()) {
          walk(path);
          continue;
        }
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const s = fstatSync(fd);
        if (s.isFile() && s.size <= MAX_FILE_BYTES && files.length < MAX_FILES) files.push({ name: relative(folder, path), content: readFileSync(fd) });
        else omitted.push(relative(folder, path));
      } catch {
        omitted.push(relative(folder, path));
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
  };
  try {
    if (!lstatSync(folder).isDirectory()) return undefined;
    walk(folder);
  } catch {
    return undefined;
  }
  return { files, omitted };
}

/** Some tools make folders that are read-only, for example the module cache of Go. */
function removeAll(root: string): boolean {
  const remove = () => { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); };
  try {
    remove();
    return true;
  } catch {
    try {
      const open = (dir: string) => {
        chmodSync(dir, 0o700);
        for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) open(join(dir, e.name));
      };
      open(root);
      remove();
      return true;
    } catch {
      return false;
    }
  }
}
