import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { type BaseOption, GitReader, IncorrectInputError, findBase, locateRepository } from "../src/index.ts";
import { SampleRepo, markerProgram, tempFolder } from "../testing/index.ts";

async function open(dir: string): Promise<GitReader> {
  const reader = await GitReader.open(dir);
  onTestFinished(() => { reader.close(); });
  return reader;
}

describe("the private git folder", () => {
  it("VER-22 a harmful configuration, attributes, hooks, monitor, and nested repository start no command", async () => {
    const tmp = tempFolder();
    const { program, marker } = markerProgram(tmp);
    const repo = new SampleRepo();
    const base = repo.commit({ ".gitattributes": "* filter=x diff=x merge=x\n", "a.txt": "one\n" });
    const commit = repo.commit({ "a.txt": "two\n", "b.txt": "new\n" });
    mkdirSync(join(repo.dir, "sub"));
    const nested = new SampleRepo();
    nested.commit({ s: "s" });
    renameSync(join(nested.dir, ".git"), join(repo.dir, "sub/.GIT"));
    const hooks = join(repo.dir, ".git/hooks");
    mkdirSync(hooks, { recursive: true });
    for (const h of ["post-checkout", "post-index-change", "reference-transaction"]) writeFileSync(join(hooks, h), readFileSync(program), { mode: 0o755 });
    const harmful = `[core]\n\tfsmonitor = ${program}\n\thooksPath = ${hooks}\n\tpager = ${program}\n\tsshCommand = ${program}\n[filter "x"]\n\tclean = ${program}\n\tsmudge = ${program}\n\trequired = true\n[diff "x"]\n\ttextconv = ${program}\n\tcommand = ${program}\n[diff]\n\texternal = ${program}\n`;
    for (const f of [join(repo.dir, ".git/config"), join(repo.dir, "sub/.GIT/config")]) writeFileSync(f, readFileSync(f, "utf8") + harmful);
    // The attack is real: normal git in the same repository executes the program.
    try { repo.git("status"); } catch { /* The result has no importance. */ }
    expect(existsSync(marker)).toBe(true);
    writeFileSync(marker, "");

    const git = await open(repo.dir);
    await git.requireCommit(commit, "the commit");
    expect((await git.changes(base, commit)).map((c) => [c.path, c.change])).toEqual([["a.txt", "changed"], ["b.txt", "added"]]);
    await findBase(git, commit, { base });
    const out = join(tmp, "out");
    await git.checkout(commit, out);
    expect(readFileSync(join(out, "a.txt"), "utf8")).toBe("two\n");
    expect(readFileSync(marker, "utf8")).toBe("");
  });

  it("VER-22 the checkout contains exactly the commit, no git data, and links stay links", async () => {
    const repo = new SampleRepo();
    const commit = repo.commit({ "a/b.txt": "b", "run.sh": "#!/bin/sh\n", l: { link: "/etc/hosts" } });
    repo.write({ "not-in-the-commit": "x", "a/b.txt": "changed" });
    const git = await open(repo.dir), out = join(tempFolder(), "out");
    await git.checkout(commit, out);
    expect(readdirSync(out).sort()).toEqual(["a", "l", "run.sh"]);
    expect(readFileSync(join(out, "a/b.txt"), "utf8")).toBe("b");
    expect(lstatSync(join(out, "l")).isSymbolicLink()).toBe(true);
  });

  it("VER-22 the repository does not change, and the private folder disappears", async () => {
    const repo = new SampleRepo();
    const commit = repo.commit({ a: "1" });
    const files = () => readdirSync(join(repo.dir, ".git"), { recursive: true, withFileTypes: true }).map((e) => join(e.parentPath, e.name)).sort();
    const before = files();
    const git = await GitReader.open(repo.dir);
    await git.checkout(commit, join(tempFolder(), "out"));
    git.close();
    expect(files()).toEqual(before);
    await expect(git.entry(commit, "a")).rejects.toThrow();
  });

  it("VER-22 finds a linked worktree, a subfolder, a bare repository, and a SHA-256 repository", async () => {
    const repo = new SampleRepo("main", "sha256");
    const commit = repo.commit({ "d/a": "1" });
    expect(commit).toHaveLength(64);
    const linked = join(tempFolder(), "linked"), bare = join(tempFolder(), "bare");
    repo.git("worktree", "add", "-q", linked, "-b", "x");
    repo.git("clone", "-q", "--bare", repo.dir, bare);
    expect(locateRepository(join(repo.dir, "d")).worktree).toBe(repo.dir);
    expect(locateRepository(linked)).toMatchObject({ worktree: realpathSync(linked), commonDir: join(repo.dir, ".git") });
    expect(locateRepository(bare).worktree).toBeUndefined();
    for (const dir of [join(repo.dir, "d"), linked, bare]) expect((await (await open(dir)).entry(commit, "d/a"))?.mode).toBe("100644");
    expect(() => locateRepository(tempFolder())).toThrow(IncorrectInputError);
  });

  it("VER-5 lists each change of the commit: mode, link, submodule, and rename as deletion and addition", async () => {
    const repo = new SampleRepo();
    const text = "same contents\n".repeat(20);
    const base = repo.commit({ old: text, f: "x", "ü\n\"x\"": "1" });
    repo.write({ old: null, new: text, f: { link: "old" }, "ü\n\"x\"": "2" });
    repo.git("add", "-A");
    repo.git("update-index", "--add", "--cacheinfo", `160000,${base},module`);
    repo.git("commit", "-qm", "x");
    const changes = await (await open(repo.dir)).changes(base, repo.git("rev-parse", "HEAD"));
    expect(changes.map((c) => [c.path, c.change, c.after?.mode]).sort()).toEqual([
      ["f", "changed", "120000"], ["module", "added", "160000"], ["new", "added", "100644"], ["old", "deleted", undefined], ["ü\n\"x\"", "changed", "100644"],
    ]);
  });
});

describe("the base", () => {
  const find = async (repo: SampleRepo, commit: string, option?: BaseOption) => findBase(await open(repo.dir), commit, option);

  it.each(["main", "develop", "release/2.x"])("VER-20 uses the default branch %s of origin, with no fixed name", async (branch) => {
    const repo = new SampleRepo("work");
    const base = repo.commit({ a: "1" });
    repo.remoteBranch(branch, base, true);
    const commit = repo.commit({ a: "2" });
    expect(await find(repo, commit)).toMatchObject({ diffBase: base, rulesCommit: base, source: `the default branch of origin, refs/remotes/origin/${branch}` });
    repo.git("pack-refs", "--all");
    expect((await find(repo, commit)).rulesCommit).toBe(base);
  });

  it("VER-20 the rules come from the newest commit of the target branch, also if the commit starts from an old one", async () => {
    const repo = new SampleRepo();
    const old = repo.commit({ a: "1" });
    const newest = repo.commit({ checks: "strict" });
    repo.git("checkout", "-q", "-b", "work", old);
    const commit = repo.commit({ b: "1" });
    expect(await find(repo, commit, { target: "main" })).toMatchObject({ diffBase: old, rulesCommit: newest });
  });

  it("VER-20 the order is --base, --target, the local setting, and the default branch of origin", async () => {
    const repo = new SampleRepo();
    const [a, b, c, d] = [repo.commit({ a: "1" }), repo.commit({ a: "2" }), repo.commit({ a: "3" }), repo.commit({ a: "4", target_branch: "x" })];
    repo.remoteBranch("first", a, true);
    repo.remoteBranch("second", b);
    repo.remoteBranch("third", c);
    expect((await find(repo, d)).rulesCommit).toBe(a);
    repo.git("config", "harness.targetBranch", "second");
    expect((await find(repo, d)).rulesCommit).toBe(b);
    expect((await find(repo, d, { target: "third" })).rulesCommit).toBe(c);
    expect(await find(repo, d, { base: a })).toEqual({ diffBase: a, rulesCommit: a, source: "the option --base" });
    // A local branch with the same name has no effect if there is a remote.
    repo.git("branch", "third", a);
    expect((await find(repo, d, { target: "third" })).rulesCommit).toBe(c);
  });

  it("VER-20 a source that is given but not found stops, and does not lead to the next source", async () => {
    const repo = new SampleRepo();
    const base = repo.commit({ a: "1" });
    repo.remoteBranch("main", base, true);
    const commit = repo.commit({ a: "2" });
    for (const target of ["missing", "../main", "a..b", "x.lock", "", "a b", "-x/."]) await expect(find(repo, commit, { target }), target).rejects.toThrow(IncorrectInputError);
    repo.git("config", "harness.targetBranch", "missing");
    await expect(find(repo, commit)).rejects.toThrow("does not exist");
  });

  it("VER-20 stops for the commit itself, a base that is not an ancestor, an unknown base, and no or two merge bases", async () => {
    const repo = new SampleRepo();
    const root = repo.commit({ a: "1" });
    const left = repo.commit({ l: "1" });
    repo.git("checkout", "-q", "-b", "right", root);
    const right = repo.commit({ r: "1" });
    await expect(find(repo, right, { base: right })).rejects.toThrow("is the examined commit");
    await expect(find(repo, right, { base: left })).rejects.toThrow("not an ancestor");
    await expect(find(repo, right, { base: "0".repeat(40) })).rejects.toThrow("not a commit");
    await expect(find(repo, root, { target: "main" })).rejects.toThrow("already in");
    await expect(find(repo, right)).rejects.toThrow("no target branch is known");
    repo.git("merge", "-q", "-m", "m1", left);
    const crossed = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-q", "main");
    repo.git("merge", "-q", "-m", "m2", right);
    await expect(find(repo, crossed, { target: "main" })).rejects.toThrow("more than one merge base");
    repo.git("checkout", "-q", "--orphan", "alone");
    await expect(find(repo, repo.commit({ z: "1" }), { target: "main" })).rejects.toThrow("no merge base");
  });
});
