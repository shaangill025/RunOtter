import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { matchesPath, policyFormat } from "@harness/contracts";
import { type Files, SampleRepo, markerProgram, tempFolder } from "@harness/verification/testing";
import { parseChecks } from "@harness/verification";
import { initRepository } from "../src/index.ts";

const ALL = [".harness/policy.yaml", ".harness/checks.yaml", "AGENTS.md", "CLAUDE.md", ".harness/verify", ".harness/skills", ".harness/tasks"];
const read = (repo: SampleRepo, path: string) => readFileSync(join(repo.dir, path), "utf8");
const checksOf = (repo: SampleRepo) => parseChecks(read(repo, ".harness/checks.yaml"), "x");
async function init(files: Files, target?: string) {
  const repo = new SampleRepo();
  repo.commit(files);
  return { repo, outcome: await initRepository({ repository: repo.dir, ...(target === undefined ? {} : { target }) }) };
}

describe("harness repo init", () => {
  it("REPO-1 makes files that obey their schemas, with tier 0, and changes nothing the second time", async () => {
    const { repo, outcome } = await init({ a: "1" });
    expect(outcome.created).toEqual(ALL);
    expect(policyFormat.read(parse(read(repo, ".harness/policy.yaml")))).toEqual({ schema_version: 2, tier: 0 });
    for (const f of [".harness/policy.yaml", ".harness/checks.yaml"]) expect(parse(read(repo, f)), f).toMatchObject({ schema_version: 2 });
    expect(checksOf(repo).checks).toHaveLength(1);
    const tree = () => { repo.git("add", "-A"); return repo.git("write-tree"); };
    const before = tree();
    const again = await initRepository({ repository: repo.dir });
    expect([again.created, [...again.kept].sort()]).toEqual([[], [...ALL].sort()]);
    expect(tree()).toBe(before);
  });

  it("REPO-1 changes no file that exists, also a link with no target", async () => {
    const { repo, outcome } = await init({ "AGENTS.md": "mine", "CLAUDE.md": { link: "absent" }, ".harness/checks.yaml": "not: valid", ".harness/verify/a.mjs": "1" });
    expect(outcome.created).toEqual([".harness/policy.yaml", ".harness/skills", ".harness/tasks"]);
    expect([read(repo, "AGENTS.md"), read(repo, ".harness/checks.yaml"), readdirSync(join(repo.dir, ".harness/verify"))]).toEqual(["mine", "not: valid", ["a.mjs"]]);
    expect(outcome.notes.join()).toContain("CLAUDE.md exists and was not changed");
  });

  it("REPO-1 a link or a file in the place of a folder stops the command before it writes", async () => {
    const outside = tempFolder();
    for (const files of [{ ".harness": { link: outside } }, { ".harness/verify": { link: outside } }, { ".harness": "x" }] satisfies Files[]) {
      await expect(init(files)).rejects.toThrow("is not a folder");
      expect(readdirSync(outside)).toEqual([]);
    }
  });

  it.each<[string, Files, string[][], string[] | undefined]>([
    ["pnpm", { "package.json": '{"scripts":{"test":"x","lint":"y","deploy":"z"}}', "pnpm-lock.yaml": "" }, [["pnpm", "run", "lint"], ["pnpm", "run", "test"]], ["pnpm", "install", "--frozen-lockfile"]],
    ["npm with no lock file", { "package.json": '{"scripts":{"test":"x"}}' }, [["npm", "run", "test"]], undefined],
    ["npm", { "package.json": '{"scripts":{"test":"x"}}', "package-lock.json": "{}" }, [["npm", "run", "test"]], ["npm", "ci"]],
    ["new yarn", { "package.json": '{"packageManager":"yarn@4.1.0","scripts":{"test":"x"}}', "yarn.lock": "__metadata:\n" }, [["yarn", "run", "test"]], ["yarn", "install", "--immutable"]],
    ["make", { Makefile: "VAR := 1\ntest: build\n\ttrue\n" }, [["make", "test"]], undefined],
  ])("REPO-1 uses the check commands that it finds: %s", async (_, files, checks, setup) => {
    const { repo } = await init(files);
    expect(checksOf(repo).checks.map((c) => c.run)).toEqual(checks);
    expect(checksOf(repo).setup[0]?.run).toEqual(setup);
    for (const c of checks) expect(read(repo, "AGENTS.md")).toContain(c.join(" "));
  });

  it("REPO-1 with no check command, the check always fails and a note tells the person", async () => {
    for (const files of [{ a: "1" }, { "package.json": '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}' }, { "package.json": "{" }, { Makefile: "test := 1\n" }] satisfies Files[]) {
      const { repo, outcome } = await init(files);
      expect(checksOf(repo).checks.map((c) => [c.id, c.run.at(-1)?.endsWith("exit 1"), c.exit])).toEqual([["replace-this-check", true, 0]]);
      expect(outcome.notes.join()).toContain("Replace it");
    }
  });

  it("REPO-1 the note gives the correct reason for an absent setup command", async () => {
    const scripts = '"scripts":{"test":"x"}';
    const notes = async (files: Files) => (await init(files)).outcome.notes.join();
    expect(await notes({ "package.json": `{"packageManager":"pnpm@10.0.0",${scripts}}`, "package-lock.json": "{}" })).toContain("no lock file of pnpm was found");
    expect(await notes({ "Cargo.lock": "" })).toContain("only for package.json");
    expect(await notes({ "package.json": "{}", "package-lock.json": "{}" })).not.toContain("no setup command");
  });

  it("RUN-8 the default patterns find the test files of the usual languages", async () => {
    const { test_files } = checksOf((await init({ a: "1" })).repo);
    for (const p of ["a.test.ts", "x/a_spec.rb", "x/FooTest.java", "x/FooTests.cs", "x/FooTests.kt", "a_test.go", "x/test_a.py"]) expect(test_files.some((t) => matchesPath(t, p)), p).toBe(true);
  });

  it("REPO-11 a rules file that is a link, or that has different capital letters, gives a note", async () => {
    expect((await init({ "AGENTS.md": { link: "CLAUDE.md" }, "CLAUDE.md": "rule" })).outcome.notes.join()).toContain("AGENTS.md is a link");
    const { outcome } = await init({ "agents.md": "rule" });
    // Only a file system that ignores capital letters has this problem.
    if (outcome.kept.includes("AGENTS.md")) expect(outcome.notes.join()).toContain("different capital letters");
  });

  it("REPO-11 the pointer file contains one line that points to AGENTS.md", async () => {
    expect(read((await init({ a: "1" })).repo, "CLAUDE.md")).toBe("@AGENTS.md\n");
  });

  it("VER-20 --target writes the setting, and a branch that does not exist stops the command before it writes", async () => {
    const { repo, outcome } = await init({ a: "1" }, "main");
    expect(repo.git("config", "--get-all", "harness.targetBranch")).toBe("main");
    expect(outcome.notes.join()).not.toContain("No target branch");
    expect((await init({ a: "1" })).outcome.notes.join()).toContain("--target");
    for (const target of ["absent", "../../HEAD", "", "--global"]) {
      const other = new SampleRepo();
      other.git("update-ref", "refs/heads/--global", other.commit({ a: "1" }));
      await expect(initRepository({ repository: other.dir, target })).rejects.toThrow();
      expect([existsSync(join(other.dir, ".harness")), other.git("config", "--list").includes("harness")]).toEqual([false, false]);
    }
  });

  it.each<[string, (repo: SampleRepo, other: SampleRepo, outside: string) => void]>([
    ["config is a link to an absent file", (r, _, out) => { r.write({ ".git/config": { link: join(out, "new") } }); }],
    ["config is a link to a file of the user", (r, _, out) => { r.write({ ".git/config": { link: join(out, "user") } }); }],
    ["commondir names a different repository", (r, o) => { r.write({ ".git/commondir": join(o.dir, ".git") }); }],
    [".git is a file that names a different repository", (r, o) => { r.write({ ".git": `gitdir: ${join(o.dir, ".git")}\n` }); }],
    [".git is a link to a different repository", (r, o) => { r.write({ ".git": { link: join(o.dir, ".git") } }); }],
    [".git names a worktree of a different repository", (r, o) => { o.git("worktree", "add", "-q", "../w"); r.write({ ".git": `gitdir: ${join(o.dir, ".git/worktrees/w")}\n` }); }],
    ["a false worktree uses a different repository", (r, o) => {
      r.write({ "g/worktrees/x/HEAD": "ref: refs/heads/main\n", "g/worktrees/x/commondir": join(o.dir, ".git"), "g/worktrees/x/gitdir": join(r.dir, ".git"), ".git": "gitdir: g/worktrees/x\n" });
    }],
  ])("REPO-1 --target writes nothing outside the repository: %s", async (_, attack) => {
    const repo = new SampleRepo(), other = new SampleRepo(), outside = tempFolder();
    for (const r of [repo, other]) r.commit({ a: "1" });
    writeFileSync(join(outside, "user"), "[user]\n\tname = x\n");
    const state = () => [readdirSync(outside), readFileSync(join(outside, "user"), "utf8"), readFileSync(join(other.dir, ".git/config"), "utf8")];
    attack(repo, other, outside);
    const before = state();
    await expect(initRepository({ repository: repo.dir, target: "main" })).rejects.toThrow();
    expect(state()).toEqual(before);
    expect(existsSync(join(repo.dir, ".harness"))).toBe(false);
  });

  it("VER-20 --target operates in a linked worktree", async () => {
    const repo = new SampleRepo();
    repo.commit({ a: "1" });
    repo.git("worktree", "add", "-q", "../linked");
    await initRepository({ repository: join(repo.dir, "../linked"), target: "main" });
    expect(repo.git("config", "harness.targetBranch")).toBe("main");
  });

  it("VER-22 starts no program of the repository", async () => {
    const repo = new SampleRepo();
    repo.commit({ "package.json": '{"scripts":{"test":"touch EXECUTED"}}' });
    const { program, marker } = markerProgram(tempFolder());
    for (const key of ["core.fsmonitor", "core.editor", "core.pager", "filter.x.clean"]) repo.git("config", key, program);
    await initRepository({ repository: repo.dir, target: "main" });
    expect([existsSync(marker), existsSync(join(repo.dir, "EXECUTED"))]).toEqual([false, false]);
  });
});
