// @req RUN-8, VER-5, VER-6, VER-15
import { type Condition, foldPath, isProtectedPath, matchesPath, sensitiveFileKind } from "@harness/contracts";
import { type Change, type GitReader, isFile } from "./git.ts";

/** The fields of package.json that select a program or change how a package manager or a test tool operates. */
const MANIFEST_FIELDS = [
  "scripts", "packageManager", "devEngines", "workspaces", "bin", "imports", "pnpm", "yarn", "resolutions", "overrides",
  "jest", "vitest", "mocha", "ava", "nyc", "c8", "tap", "babel",
];
/** Manifests that the harness does not read. Each change to one needs a decision. */
const OPAQUE_MANIFESTS = ["pyproject.toml", "setup.py", "cargo.toml", "build.rs", "composer.json", "gemfile", "rakefile", "makefile", "gnumakefile", "deno.json", "deno.jsonc", "build.gradle", "build.gradle.kts", "pom.xml"];

/** Finds each condition that needs a decision from a person. It reads the commits and executes nothing. */
export async function inspect(git: GitReader, changes: readonly Change[], testFiles: readonly string[]): Promise<Condition[]> {
  const found: Condition[] = [];
  for (const c of changes) {
    const add = (kind: Condition["kind"], detail: string) => found.push({ kind, path: c.path, detail });
    if (isProtectedPath(c.path)) add("protected-path", `the protected path is ${c.change}`);
    const sensitive = sensitiveFileKind(c.path);
    if (sensitive !== undefined) add(sensitive, `the file is ${c.change}`);
    const manifest = await manifestChange(git, c);
    if (manifest !== undefined) add("manifest-script", manifest);
    if (testFiles.some((p) => matchesPath(p, c.path)) && isFile(c.before)) {
      if (c.after === undefined) add("deleted-test", "the test file is deleted");
      else if (!isFile(c.after)) add("deleted-test", "the test file is not a file now");
      else if (await isEmptied(git, c.before.sha, c.after.sha)) add("empty-test", "the file contains no test now");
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

/** A call or a declaration of a test in the usual tools for JavaScript, Python, Go, Rust, Java, Ruby, and Swift. */
const TEST = /\b(?:it|test|describe|suite|scenario|specify|context)\b\s*[.("'`]|\bdef\s+test|\bclass\s+Test|\bfunc\s+[Tt]est|#\[(?:\w+::)*test|@(?:Parameterized)?Test\b|\bDeno\.test\b|\bfc\.assert\b/;

const withoutComments = (text: string) => text.replaceAll(/\/\*[\s\S]*?\*\//g, "").replaceAll(/^\s*(?:\/\/|#(?!\[)).*$/gm, "");

/** Only simple conditions: no contents, or no test call where there was one. A weaker assertion is not found. */
async function isEmptied(git: GitReader, before: string, after: string): Promise<boolean> {
  if (before === after) return false;
  const now = withoutComments((await git.blob(after)).toString("utf8"));
  return now.trim() === "" || (!TEST.test(now) && TEST.test(withoutComments((await git.blob(before)).toString("utf8"))));
}
