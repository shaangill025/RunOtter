// Shows the acceptance conditions of M1 (SPEC.md, section 11) in a sample repository, with the built command.
// Start it in the root folder of RunOtter after `pnpm typecheck`.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const program = resolve("packages/cli/dist/src/bin.js");
if (!existsSync(program)) throw new Error("build the packages first: pnpm typecheck");
const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-acceptance-")));
const repo = join(root, "repo"), marker = join(root, "EXECUTED"), lines = [];
let failed = 0;

const env = { PATH: process.env.PATH, HOME: root, XDG_STATE_HOME: join(root, "state"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "sample", GIT_AUTHOR_EMAIL: "sample@example.invalid", GIT_COMMITTER_NAME: "sample", GIT_COMMITTER_EMAIL: "sample@example.invalid" };
const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
const harness = (...args) => spawnSync(process.execPath, [program, "repo", ...args], { cwd: repo, env, encoding: "utf8" });
function commit(files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "sample");
  return git("rev-parse", "HEAD");
}
function show(condition, result, code, also = true) {
  const ok = result.status === code && also;
  if (!ok) failed++;
  lines.push(`${ok ? "pass" : "FAIL"}: ${condition} (code ${result.status}, expected ${code})`);
  if (!ok) lines.push(result.stdout, result.stderr);
}
const execute = (sha) => ["verify", sha, `--execute-on-host=${sha}`, "--basis=fixture"];
const accept = (sha) => [`--accept=${sha}`, "--decision-ref=acceptance test"];
const checks = (script) => `schema_version: 1\ntest_files: ["**/*.test.ts"]\nchecks:\n  - { id: root, run: [/bin/sh, -c, "${script}"], exit: 0, seconds: 20 }\n`;
const CHECKS = ".harness/checks.yaml";

try {
  mkdirSync(repo);
  // The target branch is not main (VER-20).
  git("init", "-q", "-b", "trunk");
  commit({ Makefile: `test:\n\ttouch '${marker}'\n` });
  show("init makes the repo harness", harness("init", "--target", "trunk"), 0, existsSync(join(repo, CHECKS)));

  git("checkout", "-q", "-b", "first");
  const first = commit({});
  show("a first repo harness needs a decision", harness(...execute(first)), 2, !existsSync(marker));
  show("a first repo harness never gets code 0", harness(...execute(first), ...accept(first)), 4, existsSync(marker));
  rmSync(marker);
  const audit = harness("audit");
  show("the audit gives four scores", audit, 0, audit.stdout.match(/: \d of 3$/gm)?.length === 4);

  git("checkout", "-q", "trunk");
  git("merge", "-q", "--ff-only", "first");
  git("checkout", "-q", "-b", "work");
  const work = commit({ "a.txt": "1" });
  const inspected = harness("verify", work);
  show("the default executes no code of the commit", inspected, 3, !existsSync(marker));
  const passed = harness(...execute(work));
  const report = /^report: (.+)$/m.exec(passed.stdout)?.[1];
  show("a commit gets evidence with no control plane", passed, 0, existsSync(marker) && report !== undefined && existsSync(report));

  const guarded = commit({ [CHECKS]: checks("exit 0") });
  show("a change to a protected path needs a decision", harness(...execute(guarded)), 2);
  show("a change to a protected path can pass only with --accept", harness(...execute(guarded), ...accept(guarded)), 0);

  // The target branch gets a stricter check after the start of the branch work.
  git("checkout", "-q", "trunk");
  commit({ [CHECKS]: checks("test -f necessary.txt") });
  show("an old start commit gets the checks of the newest commit of the target branch", harness(...execute(work)), 1);
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
const text = `${lines.join("\n")}\n`;
if (process.env.HARNESS_EVIDENCE_DIR) writeFileSync(join(process.env.HARNESS_EVIDENCE_DIR, "acceptance.txt"), text);
process.stdout.write(text);
process.exitCode = failed === 0 ? 0 : 1;
