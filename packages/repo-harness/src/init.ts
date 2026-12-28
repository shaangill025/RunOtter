// @req REPO-1, REPO-10, REPO-11
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ChecksFile, checksFormat, policyFormat } from "@harness/contracts";
import { GitReader, IncorrectInputError, targetBranch, textOf } from "@harness/verification";
import { stringify } from "yaml";
import { CHECKS_PATH } from "./checks-file.ts";

export const RULES_FILE = "AGENTS.md";
/** The engines that read a rules file with a different name, and a line that such an engine reads as an import. */
export const POINTER_FILES: Readonly<Record<string, { path: string; line: string }>> = { "claude-code": { path: "CLAUDE.md", line: `@${RULES_FILE}` } };
const FOLDERS = [".harness/verify", ".harness/skills", ".harness/tasks"];
/** In this order. Only the names are used, so no text of the manifest goes into a file. */
const SCRIPTS = ["typecheck", "lint", "test"];
const TEST_FILES = [
  "**/*.test.*", "**/*.spec.*", "**/*_test.*", "**/*_spec.*", "**/test_*.py", "**/tests/**", "**/__tests__/**",
  "**/*Test.java", "**/*Tests.java", "**/*Test.kt", "**/*Tests.kt", "**/*Test.cs", "**/*Tests.cs", "**/*Tests.swift",
];
const LOCKS: Readonly<Record<string, readonly string[]>> = {
  pnpm: ["pnpm-lock.yaml"], yarn: ["yarn.lock"], bun: ["bun.lock", "bun.lockb"], npm: ["package-lock.json", "npm-shrinkwrap.json"],
};

export interface InitOutcome {
  readonly created: readonly string[];
  readonly kept: readonly string[];
  /** What the person must do or know. */
  readonly notes: readonly string[];
}

/** Makes the repo harness in the working files. It changes no file that exists and executes no code of the repository. */
export async function initRepository(a: { readonly repository: string; readonly target?: string }): Promise<InitOutcome> {
  const git = await GitReader.open(a.repository);
  try {
    const root = git.at.worktree;
    if (root === undefined) throw new IncorrectInputError("this repository has no working files");
    const notes: string[] = [];
    const found = findCommands(root);
    const files = [
      { path: ".harness/policy.yaml", text: policy() },
      { path: CHECKS_PATH, text: checks(found) },
      { path: RULES_FILE, text: rules(found) },
      ...Object.values(POINTER_FILES).map((p) => ({ path: p.path, text: `${p.line}\n` })),
    ];
    // All conditions come first, so an error leaves no part of the harness.
    const paths = [...files.map((f) => ({ path: f.path, folder: false })), ...FOLDERS.map((path) => ({ path, folder: true }))];
    const existing = new Set(paths.filter((p) => exists(root, p.path, p.folder)).map((p) => p.path));
    if (a.target !== undefined) await setTarget(git, a.target);
    else await targetBranch(git, undefined).catch((e: unknown) => {
      if (!(e instanceof IncorrectInputError)) throw e;
      notes.push("No target branch is known. Start the command again with --target <branch>.");
    });

    for (const f of files.filter((x) => !existing.has(x.path))) {
      mkdirSync(dirname(join(root, f.path)), { recursive: true });
      writeFileSync(join(root, f.path), f.text, { flag: "wx" });
    }
    for (const f of FOLDERS.filter((x) => !existing.has(x))) {
      mkdirSync(join(root, f), { recursive: true });
      // git does not keep an empty folder.
      writeFileSync(join(root, f, ".gitkeep"), "", { flag: "wx" });
    }

    if (!existing.has(CHECKS_PATH)) {
      if (found.checks.length === 0) notes.push(`No check command was found. ${CHECKS_PATH} contains a check that always fails. Replace it.`);
      else notes.push(`Examine the commands in ${CHECKS_PATH}. A program that is not in a system folder needs --tool-path during the verification.`);
      if (found.setup === undefined) notes.push(`${CHECKS_PATH} contains no setup command: ${found.noSetup}. A clean checkout has no installed dependencies.`);
    }
    const actual = readdirSync(root);
    for (const f of files.filter((x) => existing.has(x.path) && !x.path.includes("/") && !actual.includes(x.path)))
      notes.push(`A file with the name ${f.path}, but with different capital letters, exists. Change its name to ${f.path}.`);
    const isLink = existing.has(RULES_FILE) && lstatSync(join(root, RULES_FILE)).isSymbolicLink();
    if (isLink) notes.push(`${RULES_FILE} is a link. Make it a normal file that contains the rules.`);
    for (const p of Object.values(POINTER_FILES))
      if (existing.has(p.path) && textOf(join(root, p.path))?.trim() !== p.line) notes.push(`${p.path} exists and was not changed. If it contains rules, move them to ${RULES_FILE}, and keep the line ${p.line}.`);
    return { created: paths.map((p) => p.path).filter((p) => !existing.has(p)), kept: [...existing], notes };
  } finally {
    git.close();
  }
}

async function setTarget(git: GitReader, branch: string): Promise<void> {
  const { ref } = await targetBranch(git, branch);
  if (git.readRef(ref) === undefined) throw new IncorrectInputError(`the target branch ${ref} does not exist`);
  await git.setConfigValue("harness.targetBranch", branch);
}

/** An agent can put a link in the place of a folder. The command must not write to a place outside the repository. */
function exists(root: string, path: string, folder: boolean): boolean {
  const parts = path.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const part = parts.slice(0, i).join("/");
    const s = lstatSync(join(root, part), { throwIfNoEntry: false });
    if (s === undefined) return false;
    if ((i < parts.length || folder) && !s.isDirectory()) throw new IncorrectInputError(`${part} exists and is not a folder`);
  }
  return true;
}

interface Found {
  readonly setup: string[] | undefined;
  readonly noSetup: string;
  readonly checks: { id: string; run: string[] }[];
}

/** Only commands that the repository contains: scripts of package.json, or the target `test` of a Makefile. */
function findCommands(root: string): Found {
  const has = (file: string) => textOf(join(root, file)) !== undefined;
  let setup: string[] | undefined, noSetup = "the command makes one only for package.json with a lock file of npm, pnpm, yarn, or bun";
  const manifest = readManifest(textOf(join(root, "package.json")));
  if (manifest !== undefined) {
    const named = /^(npm|pnpm|yarn|bun)@/.exec(typeof manifest["packageManager"] === "string" ? manifest["packageManager"] : "")?.[1];
    const manager = named ?? Object.keys(LOCKS).find((m) => LOCKS[m]?.some(has)) ?? "npm";
    const scripts = isObject(manifest["scripts"]) ? manifest["scripts"] : {};
    const names = SCRIPTS.filter((n) => {
      const s = Object.hasOwn(scripts, n) ? scripts[n] : undefined;
      // npm writes this script into each new manifest.
      return typeof s === "string" && s.trim() !== "" && !s.includes("no test specified");
    });
    setup = LOCKS[manager]?.some(has) === true ? install(manager, textOf(join(root, "yarn.lock")) ?? "") : undefined;
    noSetup = `package.json uses ${manager}, but no lock file of ${manager} was found`;
    if (names.length > 0) return { setup, noSetup, checks: names.map((n) => ({ id: n, run: [manager, "run", n] })) };
  }
  const makefile = ["GNUmakefile", "makefile", "Makefile"].map((f) => textOf(join(root, f))).find((t) => t !== undefined);
  return { setup, noSetup, checks: /^test[ \t]*:(?!=)/m.test(makefile ?? "") ? [{ id: "test", run: ["make", "test"] }] : [] };
}

function install(manager: string, yarnLock: string): string[] {
  if (manager === "npm") return ["npm", "ci"];
  return [manager, "install", manager === "yarn" && yarnLock.includes("__metadata:") ? "--immutable" : "--frozen-lockfile"];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function readManifest(text: string | undefined): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(text ?? "");
    return isObject(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

function policy(): string {
  const layer = policyFormat.write({ schema_version: 1, tier: 0 });
  return `# The rules for agents in this repository. An agent must not change this file.
# Tier 0: a run makes only a plan. Tier 1: a run can make a PR, and a person merges it.
# An action with no rule gets the decision deny, but an agent can read the worktree.
${stringify(layer)}`;
}

function checks(found: Found): string {
  const file: ChecksFile = checksFormat.write({
    schema_version: 1, env: [], test_files: TEST_FILES,
    setup: found.setup === undefined ? [] : [{ id: "install", run: found.setup, seconds: 600 }],
    checks: found.checks.length === 0
      ? [{ id: "replace-this-check", run: ["/bin/sh", "-c", `echo "Replace this check in ${CHECKS_PATH}"; exit 1`], exit: 0, seconds: 10 }]
      : found.checks.map((c) => ({ ...c, exit: 0, seconds: 600 })),
    verify: [], modules: [],
  });
  return `# The commands that harness repo verify starts in a clean checkout, without a shell.
# A failed check blocks the commit. A change to this file needs a decision of a person.
${stringify(file)}`;
}

function rules(found: Found): string {
  const commands = [...(found.setup === undefined ? [] : [found.setup]), ...found.checks.map((c) => c.run)];
  return `# Rules for agents

<!-- Write only rules that a check cannot apply. A check in ${CHECKS_PATH} is better than a rule. -->

## Domain rules

<!-- Write one rule in each line, for example: "- An invoice that was sent does not change." -->

## Commands

${commands.length === 0 ? `<!-- Write each command of ${CHECKS_PATH} here. -->` : commands.map((c) => `- \`${c.join(" ")}\``).join("\n")}

## Procedures

<!-- Name each procedure of .harness/skills/ here. -->
`;
}
