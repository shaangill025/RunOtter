import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { VERIFY_EXIT, verifyReportFormat } from "@harness/contracts";
import { FileEvidenceStore, IncorrectInputError } from "@harness/verification";
import { SampleRepo, tempFolder } from "@harness/verification/testing";
import { verifyCommit } from "../src/index.ts";
import { CHECKS, accept, args, check, checksYaml, onHost, output, sample, statusOf, verify } from "./sample.ts";

describe("the source of the checks", () => {
  const own = { [CHECKS]: checksYaml({ checks: [check("own")] }) };

  it("VER-19 with no file in the rules commit, the first code is 2, then 4, and never 0", async () => {
    const s = sample(null, own);
    expect((await verify(onHost(s))).exit_code).toBe(2);
    expect((await verify(args(s, accept(s)))).exit_code).toBe(3);
    const r = await verify(onHost(s, accept(s)));
    expect([r.result, r.exit_code, r.checks_source]).toEqual(["candidate-checks-passed", 4, "candidate"]);
    expect(r.limits.join()).toContain("The commit defined its own checks");
    const failing = sample(null, { [CHECKS]: checksYaml({ checks: [check("own", "exit 1")] }) });
    expect((await verify(onHost(failing, accept(failing)))).exit_code).toBe(1);
  });

  it("VER-19 a file that is absent in both commits, or not correct, is incorrect input", async () => {
    await expect(verify(onHost(sample(null)))).rejects.toThrow("neither the rules commit nor the commit");
    for (const bad of ["checks: [", "a: 1", "", "schema_version: 1\nschema_version: 1", checksYaml({ checks: [] }), checksYaml({ verify: [{ id: "v", run: ["node"], script: "absent.mjs", seconds: 1 }] }), "a: &a [x, *a]"]) {
      const s = sample(null, own, { [CHECKS]: bad });
      await expect(verify(onHost(s, accept(s))), bad).rejects.toThrow(IncorrectInputError);
    }
    const link = sample(null, own, { [CHECKS]: { link: "../x" }, x: checksYaml() });
    await expect(verify(onHost(link, accept(link)))).rejects.toThrow("is not a file");
  });

  it("VER-20 a commit that starts from an old commit is examined with the newest checks of the target branch", async () => {
    const repo = new SampleRepo("trunk");
    const old = repo.commit({ [CHECKS]: checksYaml({ checks: [check("weak")] }) });
    repo.commit({ [CHECKS]: checksYaml({ checks: [check("strict", "exit 1")] }) });
    repo.git("checkout", "-q", "-b", "work", old);
    const commit = repo.commit({ a: "1" });
    const r = await verify({ repository: repo.dir, commit, target: "trunk", executeOnHost: commit, basis: "fixture", evidence: join(tempFolder(), "e") });
    expect([r.exit_code, statusOf(r), r.diff_base]).toEqual([1, [["strict", "failed"]], old]);
  });
});

describe("the environment of the commands", () => {
  it("REPO-12 HOME and TMPDIR are temporary, PATH is not inherited, and only the named variables are given", async () => {
    const s = sample({ env: ["CI", "ABSENT"], checks: [check("root", "touch \"$HOME/h\" \"$TMPDIR/t\"; pwd; echo \"$HOME\"; env")] });
    const tool = tempFolder();
    const r = await verify(onHost(s, { toolPaths: [tool] }), { CI: "yes", OTHER: "hidden", PATH: "/inherited", HOME: homedir() });
    const text = await output(s, r, "root");
    const [checkout = "", home = ""] = text.split("\n");
    expect(home.startsWith(homedir())).toBe(false);
    for (const dir of [checkout, home]) expect(existsSync(dir), dir).toBe(false);
    expect(text).toContain("CI=yes");
    expect(text).not.toMatch(/OTHER|\/inherited/);
    expect(r.execution?.path[0]).toBe(tool);
    expect(r.execution?.path).toContain("/usr/bin");
    expect(r.execution?.variables).toEqual(["CI", "HOME", "PATH", "TMPDIR"]);
    expect(existsSync(join(homedir(), "h"))).toBe(false);
  });

  it("REPO-12 refuses a tool folder that is relative, absent, or in the repository", async () => {
    const s = sample({}, { "node_modules/.bin/x": "1" });
    const link = join(tempFolder(), "link");
    symlinkSync(join(s.repo.dir, "node_modules"), link);
    for (const p of ["bin", "/does/not/exist", join(s.repo.dir, "node_modules/.bin"), link, `/usr/bin:${s.repo.dir}`])
      await expect(verify(onHost(s, { toolPaths: [p] })), p).rejects.toThrow(IncorrectInputError);
  });

  it("VER-2 the commands see exactly the commit, not the working files", async () => {
    const s = sample({ checks: [check("root", "cat src/a.ts; ls -A")] });
    s.repo.write({ "src/a.ts": "changed later", "extra.txt": "x" });
    expect((await output(s, await verify(onHost(s)), "root")).split("\n")).toEqual(["2.harness", "src", ""]);
  });

  it("VER-11 hides the value of a named secret variable and known secret forms in the evidence", async () => {
    const token = ["ghp", "_", "a1".repeat(18)].join("");
    const s = sample({ env: ["MY_TOKEN"], checks: [check("root", `echo "$MY_TOKEN"; echo ${["gh", "p_"].join("")}''${"a1".repeat(18)}`)] });
    const text = await output(s, await verify(onHost(s), { MY_TOKEN: "correct-horse" }), "root");
    expect(text).toBe("[secret hidden]\n[secret hidden]\n");
    expect(text).not.toContain(token);
  });
});

describe("the verify scripts", () => {
  const script = (id: string, file: string) => ({ id, run: ["/bin/sh"], script: file, seconds: 10 });
  const start = {
    ".harness/verify/view.sh": ". \"$(dirname \"$0\")/lib.sh\"\ntest -f src/a.ts && mkdir -p \"$HARNESS_EVIDENCE_DIR/d\" && shot > \"$HARNESS_EVIDENCE_DIR/d/shot.txt\"\nln -s /etc/hosts \"$HARNESS_EVIDENCE_DIR/link\"\n",
    ".harness/verify/lib.sh": "shot() { echo picture; }\n",
  };

  it("REPO-3 come from the rules commit, operate in the checkout after the checks, and their files become evidence", async () => {
    const s = sample({ verify: [script("view", "view.sh")] }, { ".harness/verify/view.sh": "exit 1\n" }, start);
    const r = await verify(onHost(s, accept(s)));
    expect([r.exit_code, statusOf(r)]).toEqual([0, [["root", "passed"], ["view", "passed"]]]);
    const file = r.evidence.find((e) => e.name === "view: d/shot.txt");
    expect(file).toMatchObject({ origin: "candidate" });
    expect(Buffer.from((await new FileEvidenceStore(s.evidence).read("local", r.run_id, file?.id ?? "")) ?? []).toString()).toBe("picture\n");
    expect(r.commands[1]?.detail).toContain("link");
    expect(r.evidence.some((e) => e.name?.includes("link"))).toBe(false);
    expect(r.execution?.variables).toContain("HARNESS_EVIDENCE_DIR");
  });

  it("REPO-3 a linked folder does not become evidence, and a script that removes its folder fails with a full report", async () => {
    const outside = tempFolder();
    writeFileSync(join(outside, "private.txt"), "private");
    const s = sample({ verify: [script("link", "link.sh"), script("gone", "gone.sh")] }, undefined, { ".harness/verify/link.sh": `ln -s '${outside}' $HARNESS_EVIDENCE_DIR/d\n`, ".harness/verify/gone.sh": "rm -rf $HARNESS_EVIDENCE_DIR\n" });
    const r = await verify(onHost(s));
    expect([r.exit_code, statusOf(r)]).toEqual([1, [["root", "passed"], ["link", "passed"], ["gone", "failed"]]]);
    expect(r.evidence.map((e) => e.name).filter((n) => n?.includes("private"))).toEqual([]);
    expect(r.commands[1]?.detail).toContain("not kept");
  });

  it("REPO-7 the scripts of a changed module operate, and a path with no star means the full folder", async () => {
    const start = { ".harness/verify/m.sh": "exit 1\n" };
    const modules = [{ name: "billing", paths: ["src/billing"], verify: [script("m", "m.sh")] }];
    expect((await verify(onHost(sample({ modules }, undefined, start)))).exit_code).toBe(0);
    const r = await verify(onHost(sample({ modules }, { "src/billing/deep/x.ts": "1" }, start)));
    expect([r.exit_code, r.commands.map((c) => [c.id, c.module])]).toEqual([1, [["root", undefined], ["m", "billing"]]]);
  });

  it("REPO-7 a different use of capital letters does not avoid the checks of a module", async () => {
    const s = sample({ modules: [{ name: "src", paths: ["src/**"], checks: [check("strict", "exit 1")] }] }, { b: "1" });
    s.repo.git("read-tree", s.base);
    s.repo.git("update-index", "--add", "--cacheinfo", `100644,${s.repo.gitInput("x", "hash-object", "-w", "--stdin")},SRC/evil.ts`);
    s.commit = s.repo.git("commit-tree", s.repo.git("write-tree"), "-p", s.base, "-m", "x");
    expect((await verify(onHost(s))).exit_code).toBe(2);
    expect((await verify(onHost(s, accept(s)))).exit_code).toBe(1);
  });

  it("VER-19 with no file in the rules commit, the scripts and the test patterns come from the commit itself", async () => {
    const own = { ".harness/checks.yaml": checksYaml({ test_files: ["**/*.spec"], verify: [script("own", "own.sh")] }), ".harness/verify/own.sh": "exit 0\n", "a.spec": null };
    const s = sample(null, own, { "a.spec": "it('x', f)", ".harness/verify/own.sh": "exit 1\n" });
    const r = await verify(onHost(s, accept(s)));
    expect([r.exit_code, r.conditions.map((c) => c.kind)]).toEqual([4, expect.arrayContaining(["deleted-test", "no-independent-checks"])]);
  });

  it("REPO-3 a script that fails makes the verification fail, and each script gets its own empty folder", async () => {
    const s = sample({ verify: [script("one", "one.sh"), script("two", "two.sh")] }, undefined, { ".harness/verify/one.sh": "echo x > $HARNESS_EVIDENCE_DIR/x\n", ".harness/verify/two.sh": "ls -A $HARNESS_EVIDENCE_DIR | grep x || exit 9\n" });
    const r = await verify(onHost(s));
    expect([r.exit_code, r.commands.map((c) => c.exit)]).toEqual([1, [0, 0, 9]]);
  });
});

describe("the report and the evidence folder", () => {
  it("VER-17 the report is a valid file in the folder of the run, and it states the limits of the execution", async () => {
    const s = sample({});
    const { report, reportFile } = await verifyCommit(onHost(s), {});
    expect(verifyReportFormat.read(JSON.parse(readFileSync(reportFile, "utf8")))).toEqual(report);
    expect(reportFile).toBe(join(new FileEvidenceStore(s.evidence).runFolder("local", report.run_id), "report.json"));
    expect(statSync(reportFile).mode & 0o077).toBe(0);
    for (const id of ["VER-3", "VER-11", "VER-12", "VER-14", "VER-15"]) expect((await verify(onHost(s, accept(s)))).limits.join(), id).toContain(id);
    expect((await verify(args(s))).limits.join()).not.toContain("VER-12");
    expect(report.exit_code).toBe(VERIFY_EXIT.passed);
  });

  it("VER-11 the names of the evidence files and the details contain no secret", async () => {
    const known = `ghp_${"a1B2".repeat(9)}`, given = "value-of-the-variable";
    const s = sample({ env: ["MY_TOKEN"], verify: [{ id: "v", run: ["/bin/sh"], script: "v.sh", seconds: 20 }] }, { b: "1" }, {
      ".harness/verify/v.sh": `cd "$HARNESS_EVIDENCE_DIR"; for n in ${known} "$MY_TOKEN"; do echo x > "$n.txt"; ln -s x "$n.link"; done`,
    });
    const r = await verify(onHost(s), { MY_TOKEN: given });
    expect(r.commands.find((c) => c.id === "v")?.detail).toContain("not kept");
    expect(r.evidence.filter((e) => e.name?.startsWith("v: "))).toHaveLength(2);
    expect(JSON.stringify(r)).not.toMatch(new RegExp(`${known}|${given}`));
  });

  it("VER-3 the report of an execution states that the network was on", async () => {
    expect((await verify(onHost(sample({})))).limits).toContain("The network was on (VER-3).");
  });

  it("VER-16 the run is local, and the default store is in the state folder of the user", async () => {
    const s = sample({});
    const state = tempFolder();
    const { report, reportFile } = await verifyCommit({ repository: s.repo.dir, commit: s.commit, base: s.base }, { XDG_STATE_HOME: state });
    expect(report.run_id).toMatch(new RegExp(`^verify-${s.commit.slice(0, 12)}-\\d{8}T\\d{9}Z$`));
    expect(reportFile.startsWith(join(state, "runotter/evidence/orgs/local/"))).toBe(true);
  });

  it("VER-16 refuses an evidence folder in the repository, also through a link", async () => {
    const s = sample({});
    const link = join(tempFolder(), "link"), linked = join(tempFolder(), "linked");
    symlinkSync(s.repo.dir, link);
    s.repo.git("worktree", "add", "-q", linked, "-b", "x");
    for (const evidence of [join(s.repo.dir, "new/e"), join(s.repo.dir, ".git/e"), join(link, "e"), s.repo.dir])
      for (const repository of [s.repo.dir, linked]) await expect(verify(args(s, { evidence, repository })), evidence).rejects.toThrow("is in the repository");
    for (const repository of [s.repo.dir, linked]) {
      await expect(verify(args(s, { evidence: join(linked, "e"), repository }))).rejects.toThrow("is in the repository");
      await expect(verify(args(s, { toolPaths: [linked], repository }))).rejects.toThrow("is in the repository");
    }
    expect(existsSync(join(s.repo.dir, "new"))).toBe(false);
  });

  it("REPO-12 no temporary folder stays, also if a command makes folders that are read-only", async () => {
    const tmp = tempFolder(), old = process.env["TMPDIR"];
    const s = sample({ checks: [check("root", "mkdir -p $HOME/go/mod && touch $HOME/go/mod/x && chmod 500 $HOME/go/mod $HOME/go")] });
    mkdirSync(join(tmp, "t"));
    process.env["TMPDIR"] = join(tmp, "t");
    try {
      expect(tmpdir()).toBe(join(tmp, "t"));
      expect((await verify(onHost(s))).exit_code).toBe(0);
      expect(readdirSync(join(tmp, "t"))).toEqual([]);
    } finally {
      if (old === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = old;
    }
  });

  it("VER-18 a stop by the user gives no report and stops the commands", async () => {
    const s = sample({ checks: [check("root", "sleep 20")] });
    const stop = new AbortController();
    setTimeout(() => { stop.abort(); }, 1000);
    const start = performance.now();
    await expect(verifyCommit(onHost(s), {}, stop.signal)).rejects.toThrow("was stopped");
    expect(performance.now() - start).toBeLessThan(10_000);
  });
});

it("VER-22 the working files, the index, and the references of the repository do not change", async () => {
  const s = sample({ checks: [check("root", "echo x > src/a.ts")] });
  writeFileSync(join(s.repo.dir, "draft"), "x");
  const state = () => [s.repo.git("status", "--porcelain"), s.repo.git("for-each-ref"), readFileSync(join(s.repo.dir, "src/a.ts"), "utf8")];
  const before = state();
  await verify(onHost(s));
  expect(state()).toEqual(before);
});
