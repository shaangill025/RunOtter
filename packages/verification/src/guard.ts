// @req RUN-8, VER-5, VER-6, VER-15
import { type Condition, foldPath, isProtectedPath, matchesPath, sensitiveFileKind } from "@harness/contracts";
import { type Change, type GitReader, isFile } from "./git.ts";

/** The fields of package.json that contain scripts, or the configuration of a package manager or a test tool (VER-6). */
const MANIFEST_FIELDS = ["scripts", "packageManager", "devEngines", "pnpm", "yarn", "jest", "vitest", "mocha", "ava", "nyc", "c8", "tap"];
/** Manifests that can contain scripts, but that the harness does not read. Each change to one needs a decision (VER-6). */
const OPAQUE_MANIFESTS = ["pyproject.toml", "setup.py", "build.rs", "composer.json", "rakefile", "makefile", "gnumakefile", "deno.json", "deno.jsonc", "build.gradle", "build.gradle.kts", "pom.xml"];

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
        if (now === 0 && (before > 0 || c.before.sha !== c.after.sha)) add("empty-test", `the file contains no active test now; before: ${before}`);
        else if (now < before) add("deleted-test", `the file contains fewer active tests: ${before} before, ${now} now`);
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

/**
 * A call or a declaration of a test in the usual tools for JavaScript, Python, Go, Rust, Java, Ruby, and Swift.
 * A method with the name `test`, for example of a regular expression, is not a test.
 */
const TEST = /(?<![.\w$])(?:(?:Deno|t)\.)?(?:it|test|describe|suite|scenario|specify|context)\b\s*[.("'`]|\bdef\s+test|\bclass\s+Test|\bfunc\s+[Tt]est|#\[(?:\w+::)*test|@(?:Parameterized)?Test\b|\bfc\.assert\b/g;
/** A test that does not operate. */
const INACTIVE = /(?<![\w$])(?:it|test|describe|suite|context|specify)\.(?:skip|todo)\b|@(?:pytest\.mark\.skip|unittest\.skip|Disabled|Ignore)\b|#\[ignore\b/g;
/** A text, or a comment. The order of the characters decides which one starts first. */
const TEXT_OR_COMMENT = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/.*$|^[ \t]*#(?!\[).*$/gm;

/** The number of tests that can operate. It is an estimate: a renamed helper or a weaker assertion is not found. */
async function countTests(git: GitReader, sha: string): Promise<number> {
  const code = (await git.blob(sha)).toString("utf8").replace(TEXT_OR_COMMENT, (_, text: string | undefined) => (text === undefined ? "" : '""'));
  return Math.max(0, (code.match(TEST) ?? []).length - (code.match(INACTIVE) ?? []).length);
}
