// The repo harness and the workflows of RunOtter itself.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { policyFormat } from "@harness/contracts";
import { tempFolder } from "@harness/verification/testing";
import { parseChecks } from "@harness/verification";

const root = join(import.meta.dirname, "../../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
interface Step { name?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, unknown> }
interface Job { permissions?: Record<string, string>; needs?: string | string[]; if?: string; steps: Step[] }
interface Workflow { on: Record<string, unknown>; permissions: Record<string, string>; jobs: Record<string, Job> }
const FOLDER = ".github/workflows";
const workflows = readdirSync(join(root, FOLDER)).map((name) => {
  const text = read(`${FOLDER}/${name}`);
  return { name, text, w: parse(text) as Workflow };
});
const jobsOf = (w: Workflow) => Object.entries(w.jobs);
const code = (j: Job) => j.steps.map((s) => s.run ?? "").join("\n");
const named = (name: string): Workflow => {
  const found = workflows.find((x) => x.name === name);
  if (found === undefined) throw new Error(`${name} does not exist`);
  return found.w;
};

describe("the repo harness of RunOtter", () => {
  it("QLT-4 the files obey their schemas, and the checks contain each step of pnpm verify", () => {
    expect(policyFormat.read(parse(read(".harness/policy.yaml"))).tier).toBe(0);
    const checks = parseChecks(read(".harness/checks.yaml"), "checks.yaml");
    const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;
    expect(checks.checks.map((c) => c.run.join(" "))).toEqual(scripts["verify"]?.split(" && "));
    expect(checks.verify.map((v) => v.script)).toEqual(["acceptance.mjs"]);
  });
});

describe("the CI workflows", () => {
  it("VER-21 only a workflow that a person starts by hand can contain --accept", () => {
    const accepting = workflows.filter((x) => x.text.includes("--accept"));
    expect(accepting.map((x) => [x.name, Object.keys(x.w.on)])).toEqual([["harness-accept.yml", ["workflow_dispatch"]]]);
  });

  it("VER-21 the harness comes from the target branch, and the shell gets no value of the event as code", () => {
    const ref = (file: string, job: string) => named(file).jobs[job]?.steps.find((s) => s.with?.["path"] === "harness")?.with?.["ref"];
    expect(ref("harness-verify.yml", "harness-verify")).toBe("refs/heads/${{ github.event.pull_request.base.ref }}");
    expect(ref("harness-accept.yml", "verify")).toBe("${{ github.sha }}");
    for (const { name, w } of workflows) {
      expect(Object.keys(w.on), name).not.toContain("pull_request_target");
      for (const [job, j] of jobsOf(w)) expect(code(j), `${name} ${job}`).not.toContain("${{");
    }
  });

  it("VER-21 only the job that writes the status can write, and it executes no code of the commit", () => {
    const permissions = workflows.flatMap(({ name, w }) => jobsOf(w).map(([job, j]) => [`${name} ${job}`, j.permissions ?? w.permissions]));
    expect(Object.fromEntries(permissions)).toEqual({
      "ci.yml verify": { contents: "read" }, "ci.yml docker": { contents: "read" }, "ci.yml supply-chain": { contents: "read" }, "harness-verify.yml harness-verify": { contents: "read" },
      "harness-accept.yml examine-input": { "pull-requests": "read" }, "harness-accept.yml verify": { contents: "read" }, "harness-accept.yml status": { statuses: "write" },
    });
    const { status, verify } = named("harness-accept.yml").jobs;
    expect([status?.steps.length, status?.steps[0]?.uses, status?.needs, status?.if]).toEqual([1, undefined, ["examine-input", "verify"], "always() && needs.examine-input.result == 'success'"]);
    expect(verify?.needs).toBe("examine-input");
    expect(status?.steps[0]?.env).toEqual({ GH_TOKEN: "${{ github.token }}", RESULT: "${{ needs.verify.result }}" });
    expect(parse(read(`${FOLDER}/harness-accept.yml`))).toMatchObject({ env: { PR: "${{ inputs.pull_request }}", SHA: "${{ inputs.sha }}" } });
    for (const { name, text } of workflows) expect(text, name).not.toContain("continue-on-error");
  });

  // These tests execute the shell text of the workflow, with false programs in the place of gh, node, and pnpm.
  const SHA = "a".repeat(40);
  function shell(file: string, job: string, step: RegExp, env: Record<string, string>) {
    const script = named(file).jobs[job]?.steps.find((s) => step.test(s.name ?? ""))?.run;
    if (script === undefined) throw new Error("the step does not exist");
    const dir = tempFolder(), log = join(dir, "log");
    writeFileSync(log, "");
    for (const [name, end] of [["gh", 'printf "%s\\n" "$GH_ANSWER"'], ["node", 'exit "$NODE_CODE"'], ["pnpm", ":"]] as const) {
      writeFileSync(join(dir, name), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> "${log}"; done\n${end}\n`);
      chmodSync(join(dir, name), 0o755);
    }
    const github = { GITHUB_WORKSPACE: "/w", GITHUB_REPOSITORY: "o/r", GITHUB_REF: "refs/heads/main", GITHUB_REF_NAME: "main", GITHUB_SERVER_URL: "https://g", GITHUB_RUN_ID: "7", RUNNER_TEMP: "/t" };
    const r = spawnSync("/bin/bash", ["--noprofile", "--norc", "-e", "-c", script], { cwd: dir, encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin`, GH_ANSWER: "", NODE_CODE: "0", ...github, ...env } });
    return { code: r.status, args: readFileSync(log, "utf8").split("\n").slice(0, -1), dir };
  }

  it("VER-21 the workflow of the person stops if the SHA is not the head of an open pull request for the default branch", () => {
    const start = (env: Record<string, string>) => shell("harness-accept.yml", "examine-input", /^Stop if/, { PR: "6", SHA, DEFAULT: "main", GH_ANSWER: `open ${SHA} refs/heads/main`, ...env });
    const good = start({});
    expect(good.code).toBe(0);
    // The false gh gives a fixed answer, so the question must be correct too.
    expect(good.args).toEqual(["api", "repos/o/r/pulls/6", "--jq", '.state + " " + .head.sha + " refs/heads/" + .base.ref']);
    for (const env of [
      { GH_ANSWER: `open ${"b".repeat(40)} refs/heads/main` }, { GH_ANSWER: `closed ${SHA} refs/heads/main` }, { GH_ANSWER: `open ${SHA} refs/heads/other` }, { GH_ANSWER: "" },
      { GITHUB_REF: "refs/heads/other", GH_ANSWER: `open ${SHA} refs/heads/other` }, { SHA: "aaaaaaa" }, { SHA: "" }, { PR: "" }, { PR: "6/../7" },
    ] as Record<string, string>[]) expect(start(env).code, JSON.stringify(env)).not.toBe(0);
    const attack = start({ PR: "$(touch X)`touch X`;touch X" });
    expect([attack.code === 0, existsSync(join(attack.dir, "X"))]).toEqual([false, false]);
  });

  it.each([["harness-verify.yml", "harness-verify", { SHA, TARGET: "main" }, []], ["harness-accept.yml", "verify", { SHA }, [`--accept=${SHA}`, "--decision-ref", "https://g/o/r/actions/runs/7"]]] as const)(
    "VER-21 %s starts the harness of the target branch, and each code other than 0 fails the job", (file, job, env, decision) => {
      for (const code of ["0", "1", "2", "3", "4", "64"]) {
        const r = shell(file, job, /^Examine the commit/, { ...env, NODE_CODE: code });
        expect(String(r.code)).toBe(code);
        expect(r.args).toEqual([
          "/w/harness/packages/cli/dist/src/bin.js", "repo", "verify", SHA, "--target", "main", ...decision,
          `--execute-on-host=${SHA}`, "--basis", "isolated-ci", "--tool-path", r.dir, "--evidence", "/t/evidence",
        ]);
      }
    });

  it("VER-19 the status is a success only if the verification job is a success", () => {
    for (const [result, state] of [["success", "success"], ["failure", "failure"], ["cancelled", "failure"], ["skipped", "failure"], ["", "failure"]] as const) {
      const { code, args } = shell("harness-accept.yml", "status", /^Write the status/, { SHA, RESULT: result });
      expect([code, args.filter((a) => /^(?:repos|state|context)/.test(a))]).toEqual([0, [`repos/o/r/statuses/${SHA}`, `state=${state}`, "context=harness-accepted"]]);
    }
  });

  it("SEC-4 no job uses a cache, because code of a commit could write to it", () => {
    for (const { name, w } of workflows)
      for (const [job, j] of jobsOf(w)) for (const s of j.steps) {
        expect([s.with?.["cache"], s.uses?.startsWith("actions/cache") ?? false], `${name} ${job}`).toEqual([undefined, false]);
        if (s.uses?.startsWith("actions/setup-node@") === true) expect(s.with?.["package-manager-cache"]).toBe(false);
      }
  });

  it("SEC-4 each action has a full SHA, and no checkout keeps the token", () => {
    for (const { name, w } of workflows)
      for (const [, j] of jobsOf(w))
        for (const s of j.steps.filter((x) => x.uses !== undefined)) {
          expect(s.uses, name).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40}$/);
          if (s.uses?.startsWith("actions/checkout@") === true) expect(s.with?.["persist-credentials"], name).toBe(false);
        }
  });
});
