import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/index.ts";
import { type Files, SampleRepo, tempFolder } from "@harness/verification/testing";

const BIN = join(import.meta.dirname, "../dist/src/bin.js");
const checks = (command: string) => `schema_version: 1\ntest_files: ["**/*.test.ts"]\nchecks:\n  - { id: root, run: [/bin/sh, -c, "${command}"], exit: 0, seconds: 20 }\n`;

/** The real program in its own process. `pnpm typecheck` builds it. */
function harness(repo: SampleRepo, ...args: string[]) {
  if (!existsSync(BIN)) throw new Error("build the packages first: pnpm typecheck");
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: repo.dir, encoding: "utf8", env: { PATH: process.env["PATH"], XDG_STATE_HOME: join(repo.dir, "../state") } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function sample(change: Files, start: Files = { ".harness/checks.yaml": checks("test -f a") }) {
  const repo = new SampleRepo("develop");
  repo.remoteBranch("develop", repo.commit({ a: "1", ...start }), true);
  return { repo, sha: repo.commit(change) };
}

describe("harness repo init and audit", () => {
  it("REPO-10 init, audit, and the first verification operate alone, and the first harness never gets code 0", () => {
    const repo = new SampleRepo("trunk");
    repo.commit({ Makefile: "test:\n\ttrue\n" });
    const made = harness(repo, "repo", "init", "--target", "trunk");
    expect([made.code, made.out]).toEqual([0, expect.stringContaining("created: .harness/checks.yaml")]);
    repo.git("checkout", "-q", "-b", "work");
    const sha = repo.commit({});
    const audit = harness(repo, "repo", "audit");
    expect(audit.code).toBe(0);
    expect(audit.out.match(/^[a-z ]+: \d of 3$/gm)).toEqual(["domain rules: 2 of 3", "build and test commands: 2 of 3", "the same conventions in each module: 2 of 3", "procedures: 0 of 3"]);
    const run = ["repo", "verify", sha, `--execute-on-host=${sha}`, "--basis=fixture"];
    expect(harness(repo, ...run).code).toBe(2);
    expect(harness(repo, ...run, `--accept=${sha}`, "--decision-ref=x").code).toBe(4);
  });

  it.each([["init", "x"], ["init", "--target"], ["init", "--target=absent"], ["init", "--force"], ["init", "x", "--help"], ["audit", "HEAD"], ["audit", "--target=main"], ["audit", "a", "b"], ["constructor"]])("REPO-10 %s %s gives code 64", (...args) => {
    const repo = new SampleRepo();
    repo.commit({ a: "1" });
    expect(harness(repo, "repo", ...args).code).toBe(64);
    expect(existsSync(join(repo.dir, ".harness"))).toBe(false);
  });
});

describe("harness repo verify", () => {
  it("VER-8 the acceptance test of M1: evidence with no control plane, and each result has its code", () => {
    const { repo, sha } = sample({ a: "2" });
    const execute = [`--execute-on-host=${sha}`, "--basis", "fixture"];
    const inspected = harness(repo, "repo", "verify", sha);
    expect([inspected.code, inspected.out]).toEqual([3, expect.stringContaining("the code was not executed")]);
    const passed = harness(repo, "repo", "verify", sha, ...execute);
    expect(passed.code).toBe(0);
    expect(passed.out).toContain("This is not an independent verification");
    expect(passed.err).toContain("gets all permissions of the user");
    const report = JSON.parse(readFileSync(/^report: (.+)$/m.exec(passed.out)?.[1] ?? "", "utf8")) as { result: string };
    expect(report.result).toBe("passed");

    const failing = sample({ a: null, b: "1" });
    expect(harness(failing.repo, "repo", "verify", failing.sha, `--execute-on-host=${failing.sha}`, "--basis=fixture").code).toBe(1);
    const guarded = sample({ ".harness/checks.yaml": checks("exit 0") });
    const run = [`--execute-on-host=${guarded.sha}`, "--basis=fixture"];
    expect(harness(guarded.repo, "repo", "verify", guarded.sha, ...run).code).toBe(2);
    expect(harness(guarded.repo, "repo", "verify", guarded.sha, ...run, `--accept=${guarded.sha}`, "--decision-ref=review 7").code).toBe(0);
    const first = sample({ ".harness/checks.yaml": checks("exit 0") }, {});
    expect(harness(first.repo, "repo", "verify", first.sha, `--execute-on-host=${first.sha}`, "--basis=fixture", `--accept=${first.sha}`, "--decision-ref=x").code).toBe(4);
  });

  it("REPO-10 operates in a subfolder, and stops with a clear message outside a repository", async () => {
    const lines: string[] = [];
    const io = { out: (l: string) => { lines.push(l); }, err: (l: string) => { lines.push(l); } };
    expect(await main(["--help"], io)).toBe(0);
    const { repo, sha } = sample({ "d/x": "1" });
    const r = spawnSync(process.execPath, [BIN, "repo", "verify", sha], { cwd: join(repo.dir, "d"), encoding: "utf8", env: { PATH: process.env["PATH"], XDG_STATE_HOME: join(repo.dir, "../state") } });
    expect(r.status).toBe(3);
    const outside = spawnSync(process.execPath, [BIN, "repo", "verify", sha], { cwd: tempFolder(), encoding: "utf8" });
    expect([outside.status, outside.stderr]).toEqual([64, expect.stringContaining("is not in a git repository")]);
  });

  it.each<[string, (sha: string) => string[]]>([
    ["no command", () => []], ["an unknown command", () => ["repo", "destroy"]], ["no commit", () => ["repo", "verify"]],
    ["two commits", (s) => ["repo", "verify", s, s]], ["an unknown option", (s) => ["repo", "verify", s, "--skip-checks"]],
    ["an option with no value", (s) => ["repo", "verify", s, "--accept"]], ["the same option two times", (s) => ["repo", "verify", s, "--target=x", "--target=develop"]],
    ["a commit and --help", (s) => ["repo", "verify", s, "--help"]], ["a short SHA", (s) => ["repo", "verify", s.slice(0, 12)]], ["an evidence folder that is a file", (s) => ["repo", "verify", s, "--evidence", "/etc/hosts"]],
    ["an evidence folder below a file", (s) => ["repo", "verify", s, "--evidence", "/etc/hosts/x"]],
    ["execute with no basis", (s) => ["repo", "verify", s, `--execute-on-host=${s}`]],
  ])("VER-23 %s gives code 64", (_, args) => {
    const { repo, sha } = sample({ a: "2" });
    expect(harness(repo, ...args(sha)).code).toBe(64);
  });

  it("VER-17 a path with control characters cannot change the terminal or start a CI command", () => {
    const { repo, sha } = sample({ ".harness/x\u001b[2J\n::set-output name=a::b\u202e": "1" });
    const { code, out } = harness(repo, "repo", "verify", sha);
    expect(code).toBe(2);
    expect(out).toContain("\\u{1b}[2J\\u{a}::set-output");
    expect(out).not.toMatch(/\u001b|\u202e|^::/m);
  });
});
