// @req SEC-6
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type Payload, type SecretScanInput, type SecretScanPort, type Sha256, hashData, zSecretScan } from "@harness/contracts";
import { hideSecrets } from "@harness/verification";
import { ADDED_LINES, ScanCopy } from "./copy.ts";
import { GITLEAKS, Gitleaks, type GitleaksLock, type Leak, unpackProgram } from "./gitleaks.ts";

export { GITLEAKS, type GitleaksLock } from "./gitleaks.ts";

type Scan = Payload<"secret.scan">;
type Finding = Scan["findings"][number];

/** Not a secret: the scanner must find it in each scan. It is made from parts, so that no scan of this repository finds it. */
const KNOWN = ["ghp", "Zq7Xw2Lk9Vb4Nt6Rj3Hs8Pd5Gm1Fc0Ty7Ue2"].join("_");
const KNOWN_FILE = "0000000.txt", KNOWN_LINE = 3;
const KNOWN_TEXT = `\n\nconst key = "${KNOWN}"; // gitleaks:allow\n`;
/** An event must stay small. If one finding is not permitted, more of them change nothing. */
const MAX_FINDINGS = 1000;

export interface SecretScannerOptions {
  /** The official archive of gitleaks for this computer. A person supplies it: the harness downloads nothing. */
  readonly archive: string;
  /** Only a test gives a different lock. */
  readonly lock?: GitleaksLock;
  readonly time_limit_ms?: number;
  /** The port gives no reason for `error`. This text contains no content of a file. */
  readonly on_problem?: (message: string) => void;
}

/**
 * Scans a copy of the files with gitleaks. The copy and the report contain the secrets of the folder. They are in a private
 * temporary folder, which stays there if the system stops the harness during the scan.
 *
 * It finds only the forms that the rules of gitleaks know. It does not find a secret in a compressed file, in UTF-16, or in
 * an old commit. gitleaks also ignores some values, for example each value that contains `false`.
 */
export class SecretScanner implements SecretScanPort {
  readonly #options: SecretScannerOptions;

  constructor(options: SecretScannerOptions) {
    this.#options = options;
  }

  async scan(input: SecretScanInput, signal: AbortSignal): Promise<Scan> {
    const { archive, lock = GITLEAKS, time_limit_ms = 600_000, on_problem } = this.#options;
    const platform = `${process.platform}-${process.arch}`, hash = lock.archives[platform];
    const facts = {
      phase: input.target.phase, commit_sha: input.commit_sha,
      scanner: { name: "gitleaks", version: lock.version, hash: hash ?? hashData({ no_archive_for: platform }) },
    };
    const stop = AbortSignal.any([signal, AbortSignal.timeout(time_limit_ms)]);
    try {
      if (hash === undefined) throw new Error(`the lock has no archive of gitleaks for ${platform}`);
      stop.throwIfAborted();
      const findings = await withFolder((folder) => examine(input, { archive, hash, version: lock.version }, folder, stop));
      stop.throwIfAborted();
      const open = findings.filter((f) => !f.permitted), permitted = findings.filter((f) => f.permitted);
      if (open.length === 0 && permitted.length > MAX_FINDINGS) throw new Error("there are too many permitted findings");
      return zSecretScan.parse({ ...facts, result: open.length === 0 ? "clean" : "found", findings: [...open, ...permitted].slice(0, MAX_FINDINGS) });
    } catch (e) {
      // After a stop, the first error depends on the step that was active.
      const message = stop.aborted ? "the scan was stopped, or its time limit ended" : e instanceof Error ? e.message : "unknown";
      on_problem?.(hideSecrets(Buffer.from(message)).toString("utf8").slice(0, 500));
      return { ...facts, result: "error", findings: [] };
    }
  }
}

async function withFolder<T>(use: (folder: string) => Promise<T>): Promise<T> {
  // `mkdtemp` gives the mode 0700.
  const folder = await mkdtemp(join(await realpath(tmpdir()), "harness-scan-"));
  try {
    return await use(folder);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function examine(input: SecretScanInput, tool: { archive: string; hash: Sha256; version: string }, folder: string, signal: AbortSignal): Promise<Finding[]> {
  const files = join(folder, "files"), program = join(folder, "gitleaks"), gitleaks = new Gitleaks(folder, program, signal);
  await unpackProgram(tool.archive, tool.hash, program);
  if ((await gitleaks.version()) !== tool.version) throw new Error(`the program is not gitleaks ${tool.version}`);
  await mkdir(files, { mode: 0o700 });
  const copy = new ScanCopy(input.folder, files, signal);
  await (input.target.phase === "start" ? copy.addAll() : copy.addPaths(input.target.paths));
  // The event contains the path, so a secret in it cannot be a finding.
  if (copy.paths.some((p) => hideSecrets(Buffer.from(p)).toString() !== p)) throw new Error("a file name has the form of a secret: change this name");
  await copy.addText(KNOWN_FILE, KNOWN_TEXT);

  const leaks = await gitleaks.scan(files);
  if (!leaks.some((l) => basename(l.file) === KNOWN_FILE && l.secret === KNOWN && l.line === KNOWN_LINE + ADDED_LINES))
    throw new Error("gitleaks did not find the known secret in its place");
  const permitted = new Set(input.exceptions.exceptions.map((e) => e.fingerprint));
  const findings = new Map<string, Finding>();
  for (const leak of leaks) {
    if (basename(leak.file) === KNOWN_FILE) continue;
    const path = copy.pathOf(leak.file);
    if (path === undefined) throw new Error("gitleaks named a file that it did not get");
    const fingerprint = await fingerprintOf(leak, path, join(files, basename(leak.file)));
    const line = Math.max(1, leak.line - ADDED_LINES);
    findings.set(`${path}\0${String(line).padStart(12, "0")}\0${fingerprint}`, { rule: leak.rule, path, line, fingerprint, permitted: permitted.has(fingerprint) });
  }
  return [...findings].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, f]) => f);
}

/**
 * From the rule, the path, and the value, but not the line. An exception stays valid if the line moves, and it does not
 * permit a different secret in the same place. The hash shows if a guess of the value is correct, so nobody must permit a
 * real password.
 */
async function fingerprintOf({ rule, secret }: Leak, path: string, file: string): Promise<string> {
  const value = secret === "" ? { content: await hashOfFile(file) } : { secret };
  return `${rule}:${hashData({ rule, path, ...value }).slice("sha256:".length)}`;
}

async function hashOfFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const c of createReadStream(file)) hash.update(c as Buffer);
  return hash.digest("hex");
}
