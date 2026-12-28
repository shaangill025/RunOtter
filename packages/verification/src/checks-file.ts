// @req REPO-2, REPO-3, REPO-7, VER-19
import { type ChecksFile, SchemaVersionError, checksFormat, describeInvalid, foldPath, matchesPath } from "@harness/contracts";
import { parseDocument } from "yaml";
import { IncorrectInputError } from "./errors.ts";
import { type GitReader, isFile } from "./git.ts";

export const CHECKS_PATH = ".harness/checks.yaml";
export const VERIFY_FOLDER = ".harness/verify";
const MAX_BYTES = 1024 * 1024;

/** A path of a module includes all files below it. Capital letters have no effect. */
export function isInModule(m: ChecksFile["modules"][number], path: string): boolean {
  return m.paths.some((p) => [p, `${p}/**`].some((q) => matchesPath(foldPath(q), foldPath(path))));
}

/** Strict YAML 1.2. The caller gives the result to a schema. `runtime` uses it too, so it needs no parser of its own. */
export function parseYaml(text: string, where: string): unknown {
  const document = parseDocument(text, { version: "1.2", uniqueKeys: true });
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem !== undefined) throw new IncorrectInputError(`${where} is not correct YAML: ${problem.message}`);
  try {
    return document.toJS({ maxAliasCount: 100 });
  } catch (e) {
    if (e instanceof ReferenceError) throw new IncorrectInputError(`${where} is not correct: ${e.message}`);
    throw e;
  }
}

export function parseChecks(text: string, where: string): ChecksFile {
  const data = parseYaml(text, where);
  try {
    return checksFormat.read(data);
  } catch (e) {
    const invalid = describeInvalid(e);
    if (invalid !== undefined) throw new IncorrectInputError(`${where} is not correct:\n${invalid}`);
    if (e instanceof SchemaVersionError) throw new IncorrectInputError(`${where} is not correct: ${e.message}`);
    throw e;
  }
}

/** The file in one commit, or undefined if the commit has none. A file that is not correct is an error. */
export async function readChecks(git: GitReader, commit: string): Promise<ChecksFile | undefined> {
  const where = `${CHECKS_PATH} in the commit ${commit.slice(0, 12)}`;
  const entry = await git.entry(commit, CHECKS_PATH);
  if (entry === undefined) return undefined;
  if (!isFile(entry)) throw new IncorrectInputError(`${where} is not a file`);
  const bytes = await git.blob(entry.sha);
  if (bytes.length > MAX_BYTES) throw new IncorrectInputError(`${where} is too large`);
  const checks = parseChecks(bytes.toString("utf8"), where);
  for (const s of [...checks.verify, ...checks.modules.flatMap((m) => m.verify)])
    if (!isFile(await git.entry(commit, `${VERIFY_FOLDER}/${s.script}`)))
      throw new IncorrectInputError(`${where} names the script ${s.script}, which is not in ${VERIFY_FOLDER}`);
  return checks;
}
