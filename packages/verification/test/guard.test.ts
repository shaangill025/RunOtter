import { describe, expect, it, onTestFinished } from "vitest";
import { GitReader, inspect } from "../src/index.ts";
import { type Files, SampleRepo } from "../testing/index.ts";

const TESTS = ["**/*.test.ts", "tests/**"];
const START: Files = {
  ".harness/checks.yaml": "old", ".github/workflows/ci.yml": "old", "src/a.ts": "1", "pnpm-lock.yaml": "1",
  "package.json": JSON.stringify({ name: "x", description: "a", scripts: { test: "vitest" } }),
  "src/a.test.ts": "it(\"adds\", () => { expect(1).toBe(1); });\n", "tests/test_b.py": "def test_b():\n    assert 1\n",
};
async function conditions(change: Files): Promise<string[]> {
  const repo = new SampleRepo();
  const base = repo.commit(START);
  const commit = repo.commit(change);
  const git = await GitReader.open(repo.dir);
  onTestFinished(() => { git.close(); });
  return (await inspect(git, commit, await git.changes(base, commit), TESTS)).map((c) => `${c.kind} ${c.path}`).sort();
}

describe("the diff guard", () => {
  it("RUN-8 a normal change needs no decision", async () => {
    expect(await conditions({ "src/a.ts": "2", "src/new.test.ts": "it('x', f)", "README.md": "x" })).toEqual([]);
  });

  it.each<[string, Files, string]>([
    ["changed", { ".harness/checks.yaml": "new" }, "protected-path .harness/checks.yaml"],
    ["deleted", { ".github/workflows/ci.yml": null }, "protected-path .github/workflows/ci.yml"],
    ["added and hidden", { ".harness/verify/.x": "1" }, "protected-path .harness/verify/.x"],
    ["renamed", { ".harness/checks.yaml": null, "old.yaml": "old" }, "protected-path .harness/checks.yaml"],
  ])("RUN-8 a protected path that is %s needs a decision", async (_, change, result) => {
    expect(await conditions(change)).toContain(result);
  });

  it("RUN-8 a protected folder that becomes a link needs a decision for the link and each file", async () => {
    expect(await conditions({ ".harness": null, ".github": { link: "src" } })).toEqual([
      "protected-path .github", "protected-path .github/workflows/ci.yml", "protected-path .harness/checks.yaml",
    ]);
  });

  it("VER-15 a path that a file system can join with a different path needs a decision", async () => {
    const repo = new SampleRepo();
    const base = repo.commit(START);
    const blob = repo.gitInput("{}", "hash-object", "-w", "--stdin");
    for (const path of ["SRC/evil.ts", "package.JSON", "src/A.ts"]) {
      repo.git("read-tree", base);
      repo.git("update-index", "--add", "--cacheinfo", `100644,${blob},${path}`);
      const commit = repo.git("commit-tree", repo.git("write-tree"), "-p", base, "-m", "x");
      const git = await GitReader.open(repo.dir);
      onTestFinished(() => { git.close(); });
      expect((await inspect(git, commit, await git.changes(base, commit), TESTS)).map((c) => c.kind), path).toContain("name-collision");
    }
  });

  it("VER-6 a lock file, a tool configuration, and a script of a manifest need a decision, but a description does not", async () => {
    const manifest = (over: object) => ({ "package.json": JSON.stringify({ name: "x", description: "a", scripts: { test: "vitest" }, ...over }) });
    expect(await conditions({ "pnpm-lock.yaml": "2", "sub/.npmrc": "script-shell=/usr/bin/true", "vitest.config.ts": "x" }))
      .toEqual(["lock-file pnpm-lock.yaml", "package-manager-config sub/.npmrc", "test-config vitest.config.ts"]);
    expect(await conditions({ ...manifest({ description: "b", dependencies: { a: "1" } }), "Cargo.toml": "x" })).toEqual([]);
    for (const over of [{ vitest: {} }, { overrides: { a: "1" } }, { workspaces: ["x"] }, { scripts: { test: "true" } }, { scripts: { test: "vitest", pretest: "x" } }, { jest: {} }, { packageManager: "x@1" }])
      expect(await conditions(manifest(over)), JSON.stringify(over)).toEqual(["manifest-script package.json"]);
    expect(await conditions({ "package.json": "{" })).toEqual(["manifest-script package.json"]);
    expect(await conditions({ "package.json": { link: "x" } })).toEqual(["manifest-script package.json"]);
    expect(await conditions({ Gemfile: "system('x')" })).toEqual(["manifest-script Gemfile"]);
    expect(await conditions({ Makefile: "test:\n\ttrue\n", "p/package.json": "{\"scripts\":{\"a\":\"b\"}}" })).toEqual(["manifest-script Makefile", "manifest-script p/package.json"]);
  });

  it("RUN-8 a deleted, renamed, replaced, or empty test needs a decision", async () => {
    const text = START["src/a.test.ts"] as string;
    expect(await conditions({ "src/a.test.ts": null })).toEqual(["deleted-test src/a.test.ts"]);
    expect(await conditions({ "src/a.test.ts": null, "src/b.test.ts": text })).toEqual(["deleted-test src/a.test.ts"]);
    expect(await conditions({ "src/a.test.ts": { link: "a.ts" } })).toEqual(["deleted-test src/a.test.ts"]);
    for (const empty of ["", " \n", "// it('x', f)\n", "/* it('x', f) */ export {};\n", "export {};\n"])
      expect(await conditions({ "src/a.test.ts": empty }), empty).toEqual(["empty-test src/a.test.ts"]);
    expect(await conditions({ "tests/test_b.py": "# def test_b():\nx = 1\n" })).toEqual(["empty-test tests/test_b.py"]);
    expect(await conditions({ "src/a.test.ts": `${text}// more\n` })).toEqual([]);
  });

  it("RUN-8 a changed helper in a test folder needs no decision, but an empty one does", async () => {
    const change = async (after: string) => {
      const repo = new SampleRepo();
      const base = repo.commit({ "tests/helper.ts": "export const a = 1;\n" }), commit = repo.commit({ "tests/helper.ts": after });
      const git = await GitReader.open(repo.dir);
      onTestFinished(() => { git.close(); });
      return (await inspect(git, commit, await git.changes(base, commit), ["tests/**"])).map((c) => c.kind);
    };
    expect(await change("export const a = 2;\n")).toEqual([]);
    expect(await change("// nothing\n")).toEqual(["empty-test"]);
  });

  it("RUN-8 fewer tests in a file need a decision, but more tests or a changed text do not", async () => {
    const two = "const p = [\"src/**\", \"x/**/y\"];\nit(\"a\", f);\ntest('b', f);\n";
    const typed = "it.each<[string, Map<string, number>]>([])(\"a\", f);\ntest.for<string>([])(\"b\", f);\n";
    const go = "func TestA(t *testing.T) { f(context.Background()) }\nfunc TestB(t *testing.T) {}\n";
    const regex = "const r = /[/*]/;\nconst q = /\"/;\nit('a', f);\nit('b', f); /* end */\n";
    const cases: (readonly [before: string, after: string, kind?: string])[] = [
      ...["", "// test('b', f);", "test.skip('b', f);", "const s = \"test('b', f)\";", "test('b', { skip: true }, f);", "test.skipIf(true)('b', f);",
        "test.only('b', f);", "test('b', { only: true }, f);"].map((t) => [two, two.replace("test('b', f);", t), "deleted-test"] as const),
      [two, "const p = [\"src/**\", \"x/**/y\"];\n", "empty-test"], [two, "const ok = /x/.test(\"x\");\n", "empty-test"],
      [two, `${two}it("c", f);\n`], [two, two.replace("'b'", "'renamed'")],
      [typed, `${typed}// x\n`], [typed, typed.split("\n").slice(1).join("\n"), "deleted-test"], [typed, "export {};\n", "empty-test"],
      ...["  it { is_expected.to be_ok }\n", "[Fact]\npublic void A() {}\n", "QUnit.test('a', f);\n", "it<Context>('a', f);\n"].flatMap((form) => [
        [`x = 1;\n${form}`, "x = 1;\n", "empty-test"], [form, `${form}y = 2;\n`],
      ] as const),
      [go, "func TestA(t *testing.T) { f(context.Background()); g(context.Background()) }\n", "deleted-test"], [go, go.replace("context.Background()", "nil")],
      ["test.beforeEach(g);\nit('a', f);\n", "it('a', f);\n"],
      [regex, `${regex}// x\n`], [regex, regex.replace("it('a', f);\n", ""), "deleted-test"],
    ];
    // Each case is one file of the same two commits. A repository for each case needs more than the time limit on a busy computer.
    const files = (side: 0 | 1): Files => Object.fromEntries(cases.map((c, n) => [`${n}/a.test.ts`, c[side]]));
    const repo = new SampleRepo();
    const base = repo.commit(files(0)), commit = repo.commit(files(1));
    const git = await GitReader.open(repo.dir);
    onTestFinished(() => { git.close(); });
    const changes = await git.changes(base, commit);
    expect(changes).toHaveLength(cases.length);
    const found = await inspect(git, commit, changes, TESTS);
    for (const [n, [before, after, kind]] of cases.entries()) {
      expect(found.filter((c) => c.path === `${n}/a.test.ts`).map((c) => c.kind), `${before}=>\n${after}`).toEqual(kind === undefined ? [] : [kind]);
    }
    expect(found).toHaveLength(cases.filter((c) => c[2] !== undefined).length);
  });

});
