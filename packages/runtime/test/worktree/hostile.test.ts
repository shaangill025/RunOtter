import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { archiveOf, file, link } from "@harness/contracts/testing";
import { SampleRepo, markerProgram, tempFolder } from "@harness/verification/testing";
import { archiveOfFolder } from "../../src/worktree/index.ts";
import { branchOf, changed, paths, sample, shareRun, succeeded, textAt } from "./sample.ts";

shareRun();

const NAMES = [".git", ".GIT", ".Git", "git~1", "GIT~1", ".git ", ".git.", ".git . .", ".git::$INDEX_ALLOCATION", ".g\u200cit", ".git\ufeff"];

describe("a hostile worktree", () => {
  it("SBX-10 each name for .git stops the run with its path, in each form, but not in a folder that is left out", async () => {
    const r = await sample();
    // Each name has its own folder, so one archive examines all names.
    const at = NAMES.map((name, i) => `src/n${String(i).padStart(2, "0")}/${name}`), refused = at.map((path) => ({ path, reason: "git-name" }));
    for (const form of [(p: string) => file(`${p}/config`, "x"), (p: string) => file(p, "gitdir: /tmp/x\n"), (p: string) => link(p, "/tmp"), (path: string) => ({ type: "folder", path }) as const])
      expect(await r.candidate(await changed(r, at.map(form))), form.toString()).toEqual({ ok: false, refused });
    expect(await r.candidate(await changed(r, [file(".git/config")]))).toEqual({ ok: false, refused: [{ path: ".git", reason: "git-name" }] });
    expect(await branchOf(r)).toBe(r.start);
    expect((await succeeded(r.candidate(await changed(r, [...at.map((p) => file(`node_modules/${p}/config`, "x")), file("n")])))).changed_paths).toEqual(["n"]);
  });

  it("SBX-10 a name that only looks similar is permitted", async () => {
    const r = await sample(), names = [".github/x", ".gitkeep", "git", ".git-x", "x.git", "a~1"];
    expect((await succeeded(r.candidate(await changed(r, names.map((n) => file(n)))))).changed_paths).toEqual([...names].sort());
  });

  /** The folder of the host after an attack. `at` has the git data. */
  const attacks: [string, string, (nested: string, at: string) => void][] = [
    ["a replaced .git folder", ".git", (from, at) => { cpSync(from, at, { recursive: true }); }],
    ["a .git file that points to a different folder", ".git", (from, at) => { writeFileSync(at, `gitdir: ${from}\n`); }],
    ["a .git link", ".git", (from, at) => { symlinkSync(from, at); }],
    ["a nested repository", "sub/.git", (from, at) => { cpSync(from, at, { recursive: true }); }],
    ["a nested repository with the name .GIT", "sub/.GIT", (from, at) => { cpSync(from, at, { recursive: true }); }],
  ];
  it.each(attacks)("SBX-10 %s starts no command of its configuration", async (_, path, attack) => {
    const r = await sample(), { program, marker } = markerProgram(tempFolder());
    const nested = new SampleRepo();
    nested.commit({ "a.txt": "x" });
    const hooks = join(tempFolder(), "hooks");
    mkdirSync(hooks);
    for (const h of ["post-index-change", "reference-transaction", "pre-commit", "post-commit"]) writeFileSync(join(hooks, h), readFileSync(program), { mode: 0o755 });
    writeFileSync(join(nested.dir, ".git/config"), `[core]\n\tfsmonitor = ${program}\n\thooksPath = ${hooks}\n[filter "x"]\n\tclean = ${program}\n\tsmudge = ${program}\n`, { flag: "a" });
    const at = join(r.run.files, path);
    mkdirSync(dirname(at), { recursive: true });
    attack(join(nested.dir, ".git"), at);
    writeFileSync(join(dirname(at), "changed.txt"), "x");

    // The attack is real if git on this system can find the folder: normal git starts the program.
    const isFound = existsSync(join(dirname(at), ".git"));
    if (path.endsWith(".git")) expect(isFound).toBe(true);
    if (isFound) {
      execFileSync("git", ["add", "changed.txt"], { cwd: dirname(at), stdio: "ignore", env: { PATH: process.env["PATH"], HOME: r.folder } });
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);
    }
    expect(await r.candidate(archiveOfFolder(r.run.files))).toEqual({ ok: false, refused: [{ path, reason: "git-name" }] });
    expect(existsSync(marker)).toBe(false);
    // Without the refused name, the same worktree gives a commit, and still no command starts.
    rmSync(at, { recursive: true });
    await succeeded(r.candidate(archiveOfFolder(r.run.files)));
    expect(existsSync(marker)).toBe(false);
  });

  it("SBX-10 attributes with a filter change no byte", async () => {
    const r = await sample(), text = "$Id$\r\nx\n";
    const c = await succeeded(r.candidate(await changed(r, [file(".gitattributes", "* text=auto eol=lf ident filter=lfs working-tree-encoding=UTF-16\n"), file("src/b.ts", text)])));
    expect(await textAt(r, c.candidate_sha, "src/b.ts")).toBe(text);
  });

  it("SBX-10 a folder that became a link is a link in the commit, and nothing outside is read", async () => {
    const r = await sample(), outside = tempFolder();
    writeFileSync(join(outside, "b.ts"), "OUTSIDE");
    rmSync(join(r.run.files, "src"), { recursive: true });
    symlinkSync(outside, join(r.run.files, "src"));
    const c = await succeeded(r.candidate(archiveOfFolder(r.run.files)));
    expect(c.changed_paths).toEqual(["src", "src/b.ts"]);
    expect(await textAt(r, c.candidate_sha, "src")).toBe(outside);
    expect(await paths(r, c.candidate_sha)).not.toContain("src/b.ts");
  });

  it("SBX-10 a pipe, a socket, a name with a backslash, and a file of 101 MB stop the run with the path", async () => {
    const r = await sample(), at = (n: string) => join(r.run.files, n);
    execFileSync("mkfifo", [at("pipe")]);
    // The path of a socket has a small maximum length.
    const server = createServer(), old = process.cwd();
    process.chdir(r.run.files);
    try {
      await new Promise<void>((done) => { server.listen("socket", done); });
    } finally {
      process.chdir(old);
    }
    onTestFinished(() => { server.close(); });
    writeFileSync(at("a\\b"), "");
    writeFileSync(at("large"), "");
    truncateSync(at("large"), 101_000_000);
    expect(await r.candidate(archiveOfFolder(r.run.files))).toEqual({
      ok: false, refused: [
        { path: "a\\b", reason: "name-with-backslash" }, { path: "large", reason: "file-too-large" }, { path: "pipe", reason: "special-file" }, { path: "socket", reason: "special-file" },
      ],
    });
  });

  it("SBX-10 a refused entry stops the run also below an ignored folder if the start commit has its path, and else not", async () => {
    const r = await sample();
    const refused = (path: string, reason: "special-file" | "name-not-utf8") => ({ type: "refused", path, reason } as const);
    expect(await r.candidate(await changed(r, [refused("build/kept.js", "special-file")]))).toMatchObject({ ok: false });
    expect(await r.candidate(await changed(r, [refused("d\\xff", "name-not-utf8"), refused("d\\xff/x", "name-not-utf8")]))).toMatchObject({ ok: false, refused: [{ reason: "name-not-utf8" }] });
    expect((await succeeded(r.candidate(await changed(r, [refused("node_modules/s", "special-file"), refused("build/\\xff", "name-not-utf8")])))).changed_paths).toEqual([]);
  });

  it.skipIf(process.platform === "darwin")("SBX-10 a name that is not UTF-8 stops the run", async () => {
    const r = await sample();
    writeFileSync(Buffer.concat([Buffer.from(`${r.run.files}/x`), Buffer.from([0xff])]), "");
    expect(await r.candidate(archiveOfFolder(r.run.files))).toEqual({ ok: false, refused: [{ path: "x\\xff", reason: "name-not-utf8" }] });
  });

  it("SBX-10 an archive with the same path two times, a path below a file, or a path that leaves the folder is an error", async () => {
    const r = await sample();
    for (const bad of [[file("a"), file("a")], [link("a", "/tmp"), file("a/b")], [file("a/b"), file("a")], [file("../x")], [file("/x")], [file("a//b")], [file("a/./b")]])
      await expect(r.candidate(archiveOf(bad)), JSON.stringify(bad.map((e) => e.path))).rejects.toThrow("the archive contains");
    expect(await branchOf(r)).toBe(r.start);
    expect(readdirSync(r.folder).sort()).toEqual(["git", "worktree"]);
  });

  it.each(["link", "pipe", "file"])("SBX-10 a file that became a %s between the list and the read stops the reader", async (kind) => {
    const dir = tempFolder(), outside = join(tempFolder(), "secret"), b = join(dir, "b");
    writeFileSync(outside, "2");
    writeFileSync(join(dir, "a"), "1");
    writeFileSync(b, "2");
    // Linux measures the time of a change in steps of some milliseconds.
    await new Promise((done) => setTimeout(done, 30));
    const all = archiveOfFolder(dir)[Symbol.asyncIterator]();
    expect((await all.next()).value).toMatchObject({ path: "a" });
    const other = join(dir, "c");
    writeFileSync(other, "3");
    rmSync(b);
    if (kind === "link") symlinkSync(outside, b);
    else if (kind === "pipe") execFileSync("mkfifo", [b]);
    else cpSync(other, b);
    await expect(all.next()).rejects.toThrow(kind === "link" ? "ELOOP" : "changed while");
  });
});
