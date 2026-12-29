import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, onTestFinished } from "vitest";
import type { SecretScanInput } from "@harness/contracts";
import { SAMPLE_SECRET, commit } from "@harness/contracts/testing";
import { tempFolder } from "@harness/verification/testing";
import { type GitleaksLock, SecretScanner, type SecretScannerOptions } from "../../src/secret-scan/index.ts";

export const PLATFORM = `${process.platform}-${process.arch}`;
export const SECRET = SAMPLE_SECRET;
export const KEY = `const key = "${SECRET}";\n`;

const made = new Map<string, { archive: string; lock: GitleaksLock }>();
let shared: string | undefined;
export function shareProgram(): void {
  afterAll(() => {
    if (shared !== undefined) rmSync(shared, { recursive: true, force: true });
    shared = undefined;
    made.clear();
  });
}

/** An archive like the one of the release, with the program of the test. `mode` selects a defect of the program. */
export function program(mode = "correct"): { archive: string; lock: GitleaksLock } {
  const before = made.get(mode);
  if (before !== undefined) return before;
  shared ??= realpathSync(mkdtempSync(join(tmpdir(), "harness-test-")));
  const dir = join(shared, mode), archive = join(dir, "gitleaks.tar.gz");
  mkdirSync(dir);
  const text = readFileSync(join(import.meta.dirname, "stand-in.mjs"), "utf8").replace('MODE = "correct"', `MODE = ${JSON.stringify(mode)}`);
  // The file has no extension. `await` and `import` need the form of a module, so a second line starts node with it.
  writeFileSync(join(dir, "gitleaks"), `#!/bin/sh\n[ "$1" = version ] && { echo ${mode === "version" ? "8.30.0" : "8.30.1"}; exit 0; }\nexec '${process.execPath}' --input-type=module -e "$(tail -n +5 "$0")" -- gitleaks "$@"\nexit 1\n${text}`, { mode: 0o755 });
  writeFileSync(join(dir, "README.md"), "x".repeat(700));
  execFileSync("tar", ["-czf", archive, "-C", dir, "README.md", "gitleaks"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const result = { archive, lock: { version: "8.30.1", archives: { [PLATFORM]: `sha256:${createHash("sha256").update(readFileSync(archive)).digest("hex")}` as const } } };
  made.set(mode, result);
  return result;
}

export function scanner(over: Partial<SecretScannerOptions> = {}, mode?: string) {
  const problems: string[] = [];
  return { problems, scanner: new SecretScanner({ ...program(mode), on_problem: (m) => problems.push(m), ...over }) };
}

export function folder(files: Readonly<Record<string, string | { link: string }>>): string {
  const dir = tempFolder();
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    if (typeof content === "string") writeFileSync(join(dir, path), content);
    else symlinkSync(content.link, join(dir, path));
  }
  return dir;
}

export const input = (dir: string, over: Partial<SecretScanInput> = {}): SecretScanInput =>
  ({ folder: dir, commit_sha: commit("c"), exceptions: { schema_version: 1, exceptions: [] }, target: { phase: "start" }, ...over });
export const permit = (...fingerprints: string[]): Partial<SecretScanInput> =>
  ({ exceptions: { schema_version: 1, exceptions: fingerprints.map((fingerprint) => ({ fingerprint, reason: "A sample." })) } });
export const never = (): AbortSignal => new AbortController().signal;

export function useVariable(name: string, value: string): void {
  const old = process.env[name];
  process.env[name] = value;
  onTestFinished(() => {
    if (old === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = old;
  });
}
export const places = async (s: SecretScanner, dir: string, over: Partial<SecretScanInput> = {}) => {
  const r = await s.scan(input(dir, over), never());
  return [r.result, r.findings.map((f) => `${f.rule} ${f.path}:${f.line}`)];
};
