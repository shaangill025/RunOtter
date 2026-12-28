// @req RUN-8, VER-5, VER-6, VER-15
import { type Condition, foldPath, isProtectedPath, matchesPath, sensitiveFileKind } from "@harness/contracts";
import { type Change, type GitReader, isFile } from "./git.ts";

/** The fields of package.json that contain scripts, or the configuration of a package manager or a test tool (VER-6). */
const MANIFEST_FIELDS = ["scripts", "packageManager", "devEngines", "pnpm", "yarn", "workspaces", "overrides", "resolutions", "jest", "vitest", "mocha", "ava", "nyc", "c8", "tap"];
/** Manifests that can contain scripts, but that the harness does not read. Each change to one needs a decision (VER-6). */
const OPAQUE_MANIFESTS = ["pyproject.toml", "setup.py", "build.rs", "composer.json", "gemfile", "rakefile", "makefile", "gnumakefile", "deno.json", "deno.jsonc", "build.gradle", "build.gradle.kts", "pom.xml"];

/** Finds each condition that needs a decision from a person. It reads the commits and executes nothing. */
export async function inspect(git: GitReader, commit: string, changes: readonly Change[], testFiles: readonly string[]): Promise<Condition[]> {
  const found: Condition[] = (await git.collisions(commit, changes)).map((c) => ({ kind: "name-collision", path: c.path, detail: `a file system can use the same name for ${c.with}` }));
  for (const c of changes) {
    const add = (kind: Condition["kind"], detail: string) => found.push({ kind, path: c.path, detail });
    if (isProtectedPath(c.path)) add("protected-path", `the protected path is ${c.change}`);
    const sensitive = sensitiveFileKind(c.path);
    if (sensitive !== undefined) add(sensitive, `the file is ${c.change}`);
    const manifest = await manifestChange(git, c);
    if (manifest !== undefined) add("manifest-script", manifest);
    if (testFiles.some((p) => matchesPath(foldPath(p), foldPath(c.path))) && isFile(c.before)) {
      if (c.after === undefined) add("deleted-test", "the test file is deleted");
      else if (!isFile(c.after)) add("deleted-test", "the test file is not a file now");
      else {
        const [before, now] = [await countTests(git, c.before.sha), await countTests(git, c.after.sha)];
        // A helper or test data in a test folder contains no test, so only the removal of all its code is a condition.
        if (now.active === 0 && (before.active > 0 || (now.blank && !before.blank))) add("empty-test", `the file contains no active test now; before: ${before.active}`);
        else if (now.active < before.active) add("deleted-test", `the file contains fewer active tests: ${before.active} before, ${now.active} now`);
        else if (now.only > before.only) add("deleted-test", "the file selects only some of its tests now");
      }
    }
  }
  return found;
}

async function manifestChange(git: GitReader, c: Change): Promise<string | undefined> {
  const name = foldPath(c.path).split("/").at(-1) ?? "";
  if (OPAQUE_MANIFESTS.includes(name)) return `the manifest is ${c.change}`;
  if (name !== "package.json") return undefined;
  const read = async (e: Change["before"]): Promise<Record<string, unknown> | undefined> => {
    if (e === undefined) return {};
    if (!isFile(e)) return undefined;
    try {
      const v: unknown = JSON.parse((await git.blob(e.sha)).toString("utf8"));
      return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };
  const [before, after] = [await read(c.before), await read(c.after)];
  if (before === undefined || after === undefined) return "the manifest is not valid JSON or not a file";
  const fields = MANIFEST_FIELDS.filter((f) => JSON.stringify(before[f]) !== JSON.stringify(after[f]));
  return fields.length === 0 ? undefined : `changed fields: ${fields.join(", ")}`;
}

const CALL = "(?:it|test|describe|suite|scenario|context|specify)";
const MODIFIER = "(?:only|each|for|concurrent|sequential|parallel|serial|describe|failing|fails|skip|todo|skipIf|runIf)";
/**
 * A call or a declaration of a test in the usual tools for JavaScript, Python, Go, Rust, Java, C#, Ruby, and Swift.
 * Not a test: a method with the name `test` of a regular expression, a hook such as `test.beforeEach`, or `context.` of Go.
 */
const TEST = new RegExp(`(?<![.\\w$])(?:(?:Deno|QUnit|t)\\.)?${CALL}(?:\\.${MODIFIER}\\b)*(?:\\s*[("'\`]|(?<=\\.(?:each|for))\\s*<|<[^<>()]*>\\()|^[ \\t]*(?:it|specify)\\s*\\{|\\[(?:Fact|Theory|Test|TestMethod|TestCase)\\b|\\bdef\\s+test|\\bclass\\s+Test|\\bfunc\\s+[Tt]est|#\\[(?:\\w+::)*test|@(?:Parameterized)?Test\\b|\\bfc\\.assert\\b`, "gm");
/** A test that does not operate, or that operates only sometimes. */
const INACTIVE = /(?<![\w$])(?:it|test|describe|suite|context|specify)\.(?:skip|todo|skipIf|runIf|fails)\b|[{,]\s*(?:skip|todo)\s*:|@(?:pytest\.mark\.skip|unittest\.skip|Disabled|Ignore)\b|#\[ignore\b/g;
/** Stops all other tests of the file. */
const ONLY = /(?<![\w$])(?:it|test|describe|suite|context|specify)\.only\b|[{,]\s*only\s*:/g;
/** A text, a regular expression, or a comment. The order of the characters decides which one starts first. */
const TEXT_OR_COMMENT = /((?<=[=(,:;!&|?{}[]\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/.*$|^[ \t]*#(?!\[).*$/gm;

/** The tests that can operate. It is an estimate: a renamed helper or a weaker assertion is not found. */
async function countTests(git: GitReader, sha: string): Promise<{ active: number; only: number; blank: boolean }> {
  const code = (await git.blob(sha)).toString("utf8").replace(TEXT_OR_COMMENT, (_, text: string | undefined) => (text === undefined ? "" : '""'));
  const count = (r: RegExp) => (code.match(r) ?? []).length;
  return { active: Math.max(0, count(TEST) - count(INACTIVE)), only: count(ONLY), blank: code.trim() === "" };
}
