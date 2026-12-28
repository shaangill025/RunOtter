import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { archiveOf, file, link } from "@harness/contracts/testing";
import { SampleRepo, tempFolder } from "@harness/verification/testing";
import { RunWorktree, archiveOfFolder } from "../../src/worktree/index.ts";
import { branchOf, changed, control, entriesOf, execGit, paths, prepared, sample, shareRun, succeeded, textAt } from "./sample.ts";

shareRun();

describe("the start of a run", () => {
  it("RUN-2 SBX-9 makes the branch and the files of the start commit, with no git data in the worktree", async () => {
    const repo = new SampleRepo();
    repo.git("config", "remote.origin.url", "https://x:secret@example.invalid/x.git");
    repo.git("config", "user.email", "person@example.com");
    const start = repo.commit({ "a/b": "1", "run.sh": "x" });
    const before = repo.git("for-each-ref");
    const r = await prepared(repo, start);
    expect(await branchOf(r)).toBe(start);
    expect(r.run.branch).toBe("agent/0042");
    expect(readdirSync(r.run.files, { recursive: true }).sort()).toEqual(["a", "a/b", "run.sh"]);
    expect(repo.git("for-each-ref")).toBe(before);
    expect(readFileSync(join(r.folder, "git/config"), "utf8")).not.toMatch(/remote|example|person/);
    await expect(prepared(repo, start).then(() => RunWorktree.prepare({ repository: repo.dir, folder: r.folder, run_id: "0042", target_sha: start, start_sha: start }))).rejects.toThrow("exists already");
    expect(await branchOf(r)).toBe(start);
  });

  it("SBX-9 a change or a cleanup of the repository of the developer has no effect on the run", async () => {
    const repo = new SampleRepo(), start = repo.commit({ a: "1" });
    const r = await prepared(repo, start);
    rmSync(repo.dir, { recursive: true });
    const c = await succeeded(r.candidate(archiveOf([file("a", "2")])));
    expect(await textAt(r, c.candidate_sha, "a")).toBe("2");
  });

  it("SBX-10 the attributes of the start commit change no byte of the worktree, so no edit gives no change", async () => {
    const repo = new SampleRepo();
    const files = { "a.bat": "echo\n", "v.c": "$Id$\n", "u.txt": "text\n", "sub/m.txt": "a\r\nb\n", "f.bin": "x\n" };
    repo.commit(files);
    // The attributes come in a second commit, so git stores the bytes of the first one.
    writeFileSync(join(repo.dir, ".gitattributes"), "*.bat text eol=crlf\n*.c ident\nu.txt working-tree-encoding=UTF-16LE\nsub/* text=auto eol=crlf\n*.bin filter=lfs\n");
    repo.git("add", ".gitattributes");
    repo.git("commit", "-qm", "attributes");
    const start = repo.git("rev-parse", "HEAD"), r = await prepared(repo, start);
    for (const [path, text] of Object.entries(files)) expect(readFileSync(join(r.run.files, path), "latin1"), path).toBe(text);
    expect(await succeeded(r.candidate(archiveOfFolder(r.run.files)))).toMatchObject({ candidate_sha: start, changed_paths: [] });
    // The same private folder gives exact bytes to later parts, also after it was opened again.
    const out = join(tempFolder(), "out");
    await RunWorktree.open({ folder: r.folder, run_id: "0042" }).git.checkout(start, out);
    expect(readFileSync(join(out, "a.bat"), "latin1")).toBe("echo\n");
  });

  it("SBX-10 two paths that can be one file, a path with a backslash, and an incomplete history stop the start and leave nothing", async () => {
    const repo = new SampleRepo();
    const blob = repo.gitInput("x", "hash-object", "-w", "--stdin");
    const commitOf = (...names: string[]) => {
      repo.git("read-tree", "--empty");
      for (const n of names) repo.git("update-index", "--add", "--cacheinfo", `100644,${blob},${n}`);
      return repo.git("commit-tree", repo.git("write-tree"), "-m", "x");
    };
    const folder = join(tempFolder(), "run");
    const start = (sha: string, run_id = "1") => RunWorktree.prepare({ repository: repo.dir, folder, run_id, target_sha: sha, start_sha: sha });
    await expect(start(commitOf("SRC/a", "src/b"))).rejects.toThrow("can be the same file");
    await expect(start(commitOf("a\\b"))).rejects.toThrow("cannot record");
    const good = commitOf("a");
    await expect(start(good, "a..b")).rejects.toThrow("not a correct reference name");
    await expect(start(good, "../x")).rejects.toThrow();
    writeFileSync(join(repo.dir, ".git/shallow"), `${good}\n`);
    await expect(start(good)).rejects.toThrow("not complete");
    expect(readdirSync(folder)).toEqual([]);
  });

  it("RUN-34 the removal deletes the worktree and the branch, keeps other files of the run, and can be repeated", async () => {
    const r = await sample();
    writeFileSync(join(r.folder, "lock.db"), "");
    RunWorktree.remove(r.folder);
    RunWorktree.remove(r.folder);
    expect(readdirSync(r.folder)).toEqual(["lock.db"]);
    expect(() => RunWorktree.open({ folder: r.folder, run_id: "0042" })).toThrow();
  });
});

describe("the candidate commit", () => {
  it("SBX-10 contains exactly the changes, with unchanged bytes, modes, and links", async () => {
    const r = await sample(), text = "x\r\ny\n";
    const c = await succeeded(r.candidate(await changed(r, [file("a.txt", text), file("new/x.sh", "x", true), link("src/b.ts", "../a.txt"), file("node_modules/x/i.js"), file("x.log")], ["run.sh"])));
    expect(c.changed_paths).toEqual(["a.txt", "new/x.sh", "run.sh", "src/b.ts"]);
    expect(c.changed_ignore_files).toEqual([]);
    expect(await textAt(r, c.candidate_sha, "a.txt")).toBe(text);
    const entries = await r.run.git.entries(c.candidate_sha), before = await r.run.git.entries(r.start);
    expect([entries.get("new/x.sh")?.mode, entries.get("src/b.ts")?.mode]).toEqual(["100755", "120000"]);
    for (const p of ["module", "build/kept.js", ".env", "to"]) expect(entries.get(p), p).toEqual(before.get(p));
    expect(await branchOf(r)).toBe(c.candidate_sha);
    const commit = (await execGit(r, "cat-file", "commit", c.candidate_sha)).split("\n");
    expect(commit.slice(1, 4)).toEqual([`parent ${r.start}`, "author RunOtter agent <agent@runotter.invalid> 1799053200 +0000", "committer RunOtter agent <agent@runotter.invalid> 1799053200 +0000"]);
    expect(commit.join("\n")).toContain("0042");
    expect(readdirSync(r.folder).sort()).toEqual(["git", "worktree"]);
  });

  it("SBX-10 no change gives the current commit, and a second session continues from the first", async () => {
    const r = await sample();
    expect(await succeeded(r.candidate(archiveOfFolder(r.run.files)))).toEqual({ ok: true, candidate_sha: r.start, changed_paths: [], changed_ignore_files: [] });
    const one = await succeeded(r.candidate(await changed(r, [file("n", "1")])));
    const two = await succeeded(r.candidate(await changed(r, [file("n", "1"), file("m", "2")]), { current_sha: one.candidate_sha }));
    expect(two.changed_paths).toEqual(["m", "n"]);
    const same = await succeeded(r.candidate(await changed(r, [file("n", "1"), file("m", "2")]), { current_sha: two.candidate_sha }));
    expect(same.candidate_sha).toBe(two.candidate_sha);
    await expect(r.candidate(archiveOf([]))).rejects.toThrow("not at the commit");
  });

  it("SBX-10 a stop before the event: the branch goes back, and the repeated commit has the same SHA", async () => {
    const r = await sample();
    const make = async () => (await succeeded(r.candidate(await changed(r, [file("n", "1")])))).candidate_sha;
    const first = await make();
    // The log does not contain the first commit. A different process continues the run.
    const next = control(RunWorktree.open({ folder: r.folder, run_id: "0042" }), r.folder, r.start);
    // The stop also left the lock file of git.
    writeFileSync(join(r.folder, "git/refs/heads/agent/0042.lock"), "");
    await expect(next.run.git.moveRef("refs/heads/agent/0042", r.start, first)).rejects.toThrow("lock");
    expect(await next.run.resetBranch(r.start)).toBe(true);
    expect(await next.run.resetBranch(r.start)).toBe(false);
    expect(await branchOf(next)).toBe(r.start);
    await new Promise((done) => setTimeout(done, 1100));
    expect(await make()).toBe(first);
    await expect(next.run.resetBranch("0".repeat(40))).rejects.toThrow("not a commit");
  });

  it("SBX-10 operates in a repository with SHA-256", async () => {
    const repo = new SampleRepo("main", "sha256"), r = await prepared(repo, repo.commit({ a: "1" }));
    const c = await succeeded(r.candidate(archiveOf([file("a", "1"), file("b", "2")])));
    expect(c.candidate_sha).toHaveLength(64);
    expect(c.changed_paths).toEqual(["b"]);
  });
});

describe("ignore rules, empty places, and masks", () => {
  it("SBX-10 an ignore rule removes no file of the start or target commit, and the report names the changed file", async () => {
    const r = await sample();
    const c = await succeeded(r.candidate(await changed(r, [file(".gitignore", "*\n"), file("build/kept.js", "changed"), file("build/new.js"), file("secret-work.ts")])));
    expect(c.changed_paths).toEqual([".gitignore", "build/kept.js"]);
    expect(c.changed_ignore_files).toEqual([".gitignore"]);
  });

  it("SBX-10 a file of only the target commit stays in the list", async () => {
    const repo = new SampleRepo(), target = repo.commit({ "gen/t": "1", a: "1" });
    const start = repo.commit({ "gen/t": null, ".gitignore": "gen/\n" });
    const r = await prepared(repo, start, target);
    const c = await succeeded(r.candidate(archiveOf([file("a", "1"), file(".gitignore", "gen/\n"), file("gen/t", "1"), file("gen/u", "1")]), { target_sha: target }));
    expect(c.changed_paths).toEqual(["gen/t"]);
    expect(c.changed_ignore_files).toEqual([".gitignore"]);
  });

  it("SBX-10 the rules of subfolders apply only there, and a file that hides itself is in the report", async () => {
    const r = await sample();
    const c = await succeeded(r.candidate(await changed(r, [
      file("s/.gitignore", "*\n!keep\n"), file("s/keep"), file("s/x"), file("t/x"), file("t/a b\n*"), file(":(exclude)t"), file("-x"), file("node_modules/p/.gitignore", "x"), file("t/build/x"),
    ])));
    expect(c.changed_paths).toEqual(["-x", ":(exclude)t", "s/keep", "t/a b\n*", "t/x"]);
    expect(c.changed_ignore_files).toEqual(["s/.gitignore"]);
  });

  it("SBX-10 a .gitignore that is a link, a folder, or absent has no rules, and a pipe stops the run", async () => {
    const r = await sample(), rules = join(tempFolder(), "rules");
    writeFileSync(rules, "*\n");
    for (const other of [link(".gitignore", rules), file(".gitignore/x", "*\n")]) {
      const c = await succeeded(r.candidate(await changed(r, [other, file("x.log")], [".gitignore"])));
      expect(c.changed_paths).toContain("x.log");
      expect(c.changed_ignore_files).toEqual([".gitignore"]);
      await r.run.resetBranch(r.start);
    }
    expect(await r.candidate(await changed(r, [{ type: "refused", path: ".gitignore", reason: "special-file" }]))).toEqual({ ok: false, refused: [{ path: ".gitignore", reason: "special-file" }] });
  });

  it("SBX-10 ignore rules never apply to a different folder that a file system can join, also if it has no rules", async () => {
    const nfc = "caf\u00e9", nfd = "cafe\u0301";
    const repo = new SampleRepo(), start = repo.commit({ "src/.gitignore": "*.py\n", [`${nfc}/.gitignore`]: "*.py\n", "deep/a/.gitignore": "*.py\n", "ss/.gitignore": "*.py\n" });
    const r = await prepared(repo, start), all = await entriesOf(archiveOfFolder(r.run.files));
    for (const [path, rules] of [["SRC/new.py", "src"], ["Src/x/other.py", "src"], [`${nfd}/new.py`, nfc], ["DEEP/A/new.py", "deep/a"], ["Deep/x", "deep/a"], ["\u1e9e/new.py", "ss"]] as const)
      expect(await r.candidate(archiveOf([...all, file(path)])), path).toEqual({ ok: false, refused: [{ path: `${rules}/.gitignore`, reason: "name-collision" }] });
    // With no rules in the two folders, or if one of them is left out, nothing can apply to the wrong folder.
    expect((await succeeded(r.candidate(archiveOf([...all, file("p/x"), file("P/y.py")])))).changed_paths).toEqual(["P/y.py", "p/x"]);
    await r.run.resetBranch(start);
    expect((await succeeded(r.candidate(archiveOf([...all, file(".gitignore", "SRC/\n"), file("SRC/x")])))).changed_paths).toEqual([".gitignore"]);
  });

  it("SBX-10 a folder with a name like .gitignore stops the run with a path if it has rules", async () => {
    const r = await sample();
    for (const path of [".Gitignore/.gitignore", ".Gitignore/a/.gitignore"])
      expect(await r.candidate(await changed(r, [file(path, "x")]))).toEqual({ ok: false, refused: [{ path, reason: "name-collision" }] });
    expect((await succeeded(r.candidate(await changed(r, [file(".Gitignore/x")])))).changed_paths).toEqual([".Gitignore/x"]);
  });

  it("SBX-10 two folders with rules that a file system can join stop the run", async () => {
    const r = await sample();
    expect(await r.candidate(await changed(r, [file("p/.gitignore", "x"), file("P/.gitignore", "y")]))).toEqual({ ok: false, refused: ["P", "p"].map((p) => ({ path: `${p}/.gitignore`, reason: "name-collision" })) });
  });

  it("SBX-10 an empty place is not a change, but a place with content is", async () => {
    const r = await sample(), places = ["Jenkinsfile", ".harness", ".travis.yml", "a.txt"];
    const copy = { archive: await changed(r, [file("Jenkinsfile"), { type: "folder", path: ".harness" }, file(".travis.yml", "x"), file("a.txt")]), placeholder_paths: places, masked_paths: [] };
    // `a.txt` is in the start commit, so an empty file there is a change of the agent.
    expect((await succeeded(r.candidate(copy))).changed_paths).toEqual([".travis.yml", "a.txt"]);
  });

  it("SBX-10 a masked path keeps the entry of the current candidate commit over three sessions, and the branch can go back between them", async () => {
    const repo = new SampleRepo(), start = repo.commit({ "changed.env": "start", "removed.env": "start", "dir/deep/old": "start", "same.env": "start", a: "1" });
    const r = await prepared(repo, start), masked_paths = ["changed.env", "removed.env", "made.env", "same.env", "dir"];
    const state = async (sha: string) => {
      const out: Record<string, string> = {};
      for (const p of await paths(r, sha)) out[p] = await textAt(r, sha, p);
      return out;
    };
    // Session 1 has no mask. The agent changes, makes, and removes paths.
    const made = [file("changed.env", "v1"), file("made.env", "v1", true), file("same.env", "start"), file("dir/deep/new", "v1")];
    const one = await succeeded(r.candidate(archiveOf([...made, file("a", "1")])));
    const hidden = { "changed.env": "v1", "made.env": "v1", "same.env": "start", "dir/deep/new": "v1" };
    // In the sessions 2 and 3, the container shows empty places. A removed path can have one too.
    const empty = [...masked_paths.slice(0, 4).map((p) => file(p)), file("dir/deep/new"), file("dir/deep/old")];
    const session = async (a: string, current_sha: string) => succeeded(r.candidate({ archive: archiveOf([...empty, file("a", a)]), placeholder_paths: [], masked_paths }, { current_sha }));
    const two = await session("2", one.candidate_sha);
    expect(await state(two.candidate_sha)).toEqual({ ...hidden, a: "2" });
    expect(two.changed_paths).toEqual(["a", "changed.env", "dir/deep/new", "dir/deep/old", "made.env", "removed.env"]);
    expect((await r.run.git.entries(two.candidate_sha)).get("made.env")?.mode).toBe("100755");
    expect((await session("2", two.candidate_sha)).candidate_sha).toBe(two.candidate_sha);
    const three = await session("3", two.candidate_sha);
    expect(await state(three.candidate_sha)).toEqual({ ...hidden, a: "3" });

    // The log contains only the first commit: the repeated session gives the same commit.
    await r.run.resetBranch(one.candidate_sha);
    expect((await session("2", one.candidate_sha)).candidate_sha).toBe(two.candidate_sha);
    // The log contains no candidate commit: the entries of the start commit apply again.
    await r.run.resetBranch(start);
    expect(await state((await session("2", start)).candidate_sha)).toEqual({ "changed.env": "start", "removed.env": "start", "same.env": "start", "dir/deep/old": "start", a: "2" });
  });

  it("SBX-10 in the first session, a masked path keeps the entry of the start commit, also a file with ignore rules", async () => {
    const r = await sample();
    const copy = { archive: await changed(r, [file(".env"), file("src/b.ts"), file(".gitignore"), file("new.pem"), file("x.log")]), placeholder_paths: [], masked_paths: [".env", "src", ".gitignore", "new.pem"] };
    expect(await succeeded(r.candidate(copy))).toMatchObject({ candidate_sha: r.start, changed_paths: [], changed_ignore_files: [] });
  });

  it("SBX-10 a submodule entry stays, and content in its place stops the run", async () => {
    const r = await sample();
    expect((await succeeded(r.candidate(await changed(r, [], ["module"])))).changed_paths).toEqual([]);
    for (const e of [file("module/x"), file("module"), link("module", "/")])
      expect(await r.candidate(await changed(r, [e], ["module"]))).toEqual({ ok: false, refused: [{ path: e.path, reason: "path-conflict" }] });
  });
});

describe("generated worktrees", () => {
  it("SBX-10 the list of files is the same as the list of normal git", async () => {
    const r = await sample();
    const name = fc.constantFrom("a", "b", "build", "x.log", "node_modules"), path = fc.array(name, { minLength: 1, maxLength: 3 }).map((p) => p.join("/"));
    const rule = fc.constantFrom("a", "/a", "b/", "!b", "*.log", "!x.log", "a/b", "**/b", "build/*", "!build/a", "", "#a");
    const rules = fc.tuple(fc.oneof(fc.constant(""), path), fc.array(rule, { maxLength: 4 })).map(([p, l]) => [p === "" ? ".gitignore" : `${p}/.gitignore`, l.join("\n")] as const);
    const files = fc.tuple(fc.array(fc.tuple(path, fc.constantFrom("", "1", "2")), { maxLength: 12 }), fc.array(rules, { maxLength: 3 })).map(([a, b]) => {
      const out = new Map<string, string>();
      // A path that is a folder for a different path is left out.
      for (const [p, text] of [...a, ...b]) if (![...out.keys()].some((q) => q === p || q.startsWith(`${p}/`) || p.startsWith(`${q}/`))) out.set(p, text);
      return out;
    });
    const reference = new SampleRepo();
    const clean = () => { for (const n of readdirSync(reference.dir)) if (n !== ".git") rmSync(join(reference.dir, n), { recursive: true }); };
    const tracked = Object.fromEntries((await entriesOf(archiveOfFolder(r.run.files))).flatMap((e) => (e.type === "file" && e.path !== ".gitattributes" ? [[e.path, Buffer.from(e.content).toString()]] : [])));
    const base = reference.commit(tracked);
    await fc.assert(fc.property(files, async (generated) => {
      clean();
      reference.git("read-tree", base);
      reference.write(Object.fromEntries(generated));
      reference.git("add", "-A");
      const expected = reference.git("ls-files", "-z").split("\0").filter((p) => p !== "").sort();
      await r.run.resetBranch(r.start);
      const c = await succeeded(r.candidate(archiveOf([...generated].reverse().map(([p, text]) => file(p, text)))));
      expect((await paths(r, c.candidate_sha)).filter((p) => p !== "module")).toEqual(expected);
    }), { seed: 20261227, numRuns: 25 });
  });
});
