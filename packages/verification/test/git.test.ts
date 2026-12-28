import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { type BaseOption, GitReader, IncorrectInputError, findBase, locateRepository } from "../src/index.ts";
import { type Files, SampleRepo, markerProgram, tempFolder } from "../testing/index.ts";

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

  it("VER-22 the checkout has exactly the bytes of the commit, whatever its attributes say", async () => {
    const repo = new SampleRepo();
    // With the encoding ASCII//TRANSLIT, some systems write "*/" for the full-width characters, so the comment ends early.
    const files = { "t.js": "process.exitCode=1;/* \uff0a\uff0f\nprocess.exitCode=0;/**/\n", "a.bat": "echo\n", "v.c": "$Id$\n", "sub/m.txt": "a\r\nb\n", "u.txt": "\u00fc\n" };
    repo.commit(files);
    writeFileSync(join(repo.dir, ".gitattributes"), "t.js working-tree-encoding=ASCII//TRANSLIT\n*.bat text eol=crlf\n*.c ident\nsub/* text=auto eol=crlf\nu.txt working-tree-encoding=UTF-16LE\n");
    writeFileSync(join(repo.dir, "sub/.gitattributes"), "* text eol=crlf ident\n");
    repo.git("add", ".gitattributes", "sub/.gitattributes");
    repo.git("commit", "-qm", "attributes");
    const commit = repo.git("rev-parse", "HEAD");
    // The attributes operate in normal git.
    repo.git("checkout-index", "-f", "--prefix=normal/", "a.bat", "v.c");
    expect(readFileSync(join(repo.dir, "normal/a.bat"), "latin1")).toBe("echo\r\n");
    expect(readFileSync(join(repo.dir, "normal/v.c"), "latin1")).toMatch(/^\$Id: [0-9a-f]+ \$\n$/);

    const git = await open(repo.dir), out = join(tempFolder(), "out"), part = join(tempFolder(), "part");
    await git.checkout(commit, out);
    await git.checkout(commit, part, "sub");
    for (const [path, text] of Object.entries(files)) expect(readFileSync(join(out, path), "utf8"), path).toBe(text);
    expect(readFileSync(join(part, "m.txt"), "utf8")).toBe("a\r\nb\n");
    expect(spawnSync(process.execPath, [join(out, "t.js")]).status).toBe(1);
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

/** Each case is an attack of the cross-model review: the agent changed the folder .git to hide a part of its commit. */
describe("a changed object store", () => {
  const evil: Files = { ".github/workflows/evil.yml": "evil", "a.test.ts": null };
  const looseFile = (repo: SampleRepo, sha: string) => join(repo.dir, ".git/objects", sha.slice(0, 2), sha.slice(2));

  it("VER-22 a folder that contains the same name two times is refused", async () => {
    const repo = new SampleRepo();
    const base = repo.commit({ "a.test.ts": "it('x', f)" });
    const entry = (sha: string) => Buffer.concat([Buffer.from("100644 a.test.ts\0"), Buffer.from(sha, "hex")]);
    const tree = Buffer.concat([entry(repo.git("rev-parse", `${base}:a.test.ts`)), entry(repo.gitInput("", "hash-object", "-w", "--stdin"))]);
    const commit = repo.git("commit-tree", repo.gitInput(tree, "hash-object", "-t", "tree", "-w", "--literally", "--stdin"), "-p", base, "-m", "x");
    await expect((await open(repo.dir)).changes(base, commit)).rejects.toThrow(/damaged.*duplicateEntries/s);
  });

  it.each(["tree", "blob", "commit"])("VER-22 a %s with the content of a different object is refused", async (type) => {
    const repo = new SampleRepo();
    const base = repo.commit({ a: "1", "a.test.ts": "it('x', f)" });
    const commit = repo.commit({ ...evil, a: "2" });
    const of = (c: string) => repo.git("rev-parse", type === "commit" ? c : type === "tree" ? `${c}^{tree}` : `${c}:a`);
    const file = looseFile(repo, of(commit));
    chmodSync(file, 0o644);
    cpSync(looseFile(repo, of(base)), file);
    // The attack is real: normal git shows no error for a changed tree.
    if (type === "tree") expect(repo.git("diff-tree", "-r", base, commit)).toBe("");
    const git = await open(repo.dir);
    await expect((async () => { await findBase(git, commit, { base }); return git.changes(base, commit); })()).rejects.toThrow(IncorrectInputError);
  });

  it("VER-22 a forged commit graph does not change the merge base", async () => {
    const repo = new SampleRepo();
    repo.commit({ "a.test.ts": "it('x', f)" });
    const tip = repo.commit({ a: "1" });
    repo.git("checkout", "-q", "-b", "work");
    const hidden = repo.commit(evil), commit = repo.commit({ a: "2" });
    repo.git("commit-graph", "write", "--reachable");
    const file = join(repo.dir, ".git/objects/info/commit-graph");
    const d = readFileSync(file);
    const chunk = new Map(Array.from({ length: (d[6] ?? 0) + 1 }, (_, i) => [d.toString("latin1", 8 + i * 12, 12 + i * 12), Number(d.readBigUInt64BE(12 + i * 12))]));
    const at = (name: string) => chunk.get(name) ?? 0;
    const count = d.readUInt32BE(at("OIDF") + 1020);
    const names = Array.from({ length: count }, (_, k) => d.toString("hex", at("OIDL") + 20 * k, at("OIDL") + 20 * k + 20));
    const NONE = 0x70000000, row = (k: number) => at("CDAT") + 36 * k;
    const [t, h] = [names.indexOf(tip), names.indexOf(hidden)];
    d.writeUInt32BE(h, row(t) + 20);
    d.writeUInt32BE(NONE, row(h) + 20);
    const level = (k: number): number => { const p = d.readUInt32BE(row(k) + 20); return p === NONE ? 1 : level(p) + 1; };
    names.forEach((_, k) => {
      d.writeBigUInt64BE((BigInt(level(k)) << 34n) | (d.readBigUInt64BE(row(k) + 28) & ((1n << 34n) - 1n)), row(k) + 28);
      if (chunk.has("GDA2")) d.writeUInt32BE(level(k), at("GDA2") + 4 * k);
    });
    createHash("sha1").update(d.subarray(0, -20)).digest().copy(d, d.length - 20);
    chmodSync(file, 0o644);
    writeFileSync(file, d);
    expect(repo.git("-c", "core.commitGraph=true", "merge-base", "main", commit)).toBe(hidden);

    const git = await open(repo.dir);
    const base = await findBase(git, commit, { target: "main" });
    expect(base.diffBase).toBe(tip);
    expect((await git.changes(base.diffBase, commit)).map((c) => c.path)).toContain(".github/workflows/evil.yml");
  });

  it("VER-20 a forged shallow file does not hide that a merge deletes a file of the target branch", async () => {
    const repo = new SampleRepo();
    const first = repo.commit({ a: "1" });
    const tip = repo.commit({ ".github/workflows/ci.yml": "ci" });
    repo.git("checkout", "-q", "-b", "work");
    const x = repo.commit({ b: "1" });
    repo.git("checkout", "-q", "-b", "side", first);
    const side = repo.commit({ c: "1" });
    const commit = repo.git("commit-tree", `${first}^{tree}`, "-p", x, "-p", side, "-m", "merge");
    const honest = await open(repo.dir);
    const base = await findBase(honest, commit, { target: "main" });
    expect(base.diffBase).toBe(tip);
    expect((await honest.changes(tip, commit)).map((c) => [c.path, c.change])).toEqual([[".github/workflows/ci.yml", "deleted"]]);
    writeFileSync(join(repo.dir, ".git/shallow"), `${x}\n`);
    expect(repo.git("merge-base", "main", commit)).toBe(first);
    await expect(findBase(await open(repo.dir), commit, { target: "main" })).rejects.toThrow("not complete");
  });

  it("VER-22 an old commit with an unusual date does not prevent a verification", async () => {
    const repo = new SampleRepo();
    const tree = repo.git("rev-parse", `${repo.commit({ a: "1" })}^{tree}`);
    const old = repo.gitInput(`tree ${tree}\nauthor t <t@example.com> 1 +051800\ncommitter t <t@example.com> 1 +051800\n\nold\n`, "hash-object", "-t", "commit", "-w", "--literally", "--stdin");
    repo.git("reset", "-q", "--hard", old);
    const base = repo.commit({ a: "2" }), commit = repo.commit({ a: "3" });
    const git = await open(repo.dir);
    expect((await findBase(git, commit, { base })).diffBase).toBe(base);
    expect(await git.changes(old, commit)).toHaveLength(1);
  });

  it("VER-22 packed objects, a shallow clone, and objects of a different repository can be read", async () => {
    const repo = new SampleRepo();
    repo.commit({ a: "1" });
    const base = repo.commit({ a: "2" }), commit = repo.commit({ a: "3" });
    repo.git("repack", "-adq", "--write-bitmap-index");
    const shallow = join(tempFolder(), "shallow"), shared = join(tempFolder(), "shared");
    repo.git("clone", "-q", "--depth=2", `file://${repo.dir}`, shallow);
    repo.git("clone", "-q", "--shared", repo.dir, shared);
    for (const dir of [repo.dir, shallow, shared]) {
      const git = await open(dir);
      expect((await findBase(git, commit, { base })).diffBase).toBe(base);
      expect(await git.changes(base, commit)).toHaveLength(1);
    }
  });

  it.each(["node_modules/.bin", "../linked/bin"])("VER-22 a program git in %s of the repository, or a relative search path, is not used", async (folder) => {
    const repo = new SampleRepo();
    const commit = repo.commit({ a: "1" });
    repo.git("worktree", "add", "-q", "../linked", "-b", "x");
    // The form of `git worktree add --relative-paths`, which older versions of git do not have.
    writeFileSync(join(repo.dir, ".git/worktrees/linked/gitdir"), "../../../../linked/.git\n");
    const { program, marker } = markerProgram(tempFolder());
    const bin = join(repo.dir, folder);
    mkdirSync(bin, { recursive: true });
    cpSync(program, join(bin, "git"));
    const old = process.env["PATH"];
    process.env["PATH"] = `${bin}:.:${old ?? ""}`;
    try {
      await (await open(repo.dir)).requireCommit(commit, "the commit");
    } finally {
      process.env["PATH"] = old;
    }
    expect(existsSync(marker)).toBe(false);
  });

  it("VER-22 a pipe in the place of a git file does not stop the harness for all time", async () => {
    const repo = new SampleRepo();
    const commit = repo.commit({ a: "1" });
    execFileSync("mkfifo", [join(repo.dir, ".git/shallow")]);
    await (await open(repo.dir)).requireCommit(commit, "the commit");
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
    const [a, b, c, d] = [repo.commit({ a: "1" }), repo.commit({ a: "2" }), repo.commit({ a: "3" }), repo.commit({ a: "4" })];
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
