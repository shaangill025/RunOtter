// The repo harness and the workflows of RunOtter itself.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { policyFormat } from "@harness/contracts";
import { parseChecks } from "../src/index.ts";

const root = join(import.meta.dirname, "../../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
interface Step { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, unknown> }
interface Job { permissions?: Record<string, string>; needs?: string | string[]; steps: Step[] }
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

  it("VER-21 a job that executes code of a commit has no permission to write, and the job that writes the status executes none", () => {
    for (const { name, w } of workflows)
      for (const [job, j] of jobsOf(w)) {
        const writes = Object.values(j.permissions ?? w.permissions).includes("write");
        expect(writes, `${name} ${job}`).toBe(name === "harness-accept.yml" && job === "status");
        if (writes) expect([j.steps.length, j.steps[0]?.uses, /\b(?:node|pnpm|npm|git)\b/.test(code(j))]).toEqual([1, undefined, false]);
      }
    expect(named("harness-accept.yml").jobs["status"]?.needs).toEqual(["examine-input", "verify"]);
    expect(named("harness-accept.yml").jobs["verify"]?.needs).toBe("examine-input");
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
