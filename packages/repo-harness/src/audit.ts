// @req REPO-6, REPO-10, REPO-11, REPO-13
import { type ChecksFile, foldPath, matchesPath } from "@harness/contracts";
import { GitReader, IncorrectInputError, isFile } from "@harness/verification";
import { CHECKS_PATH, isInModule, readChecks } from "./checks-file.ts";
import { RULES_FILE } from "./init.ts";

/** A longer file is cut, so a very large file cannot stop the audit for a long time. */
const MAX_BYTES = 512 * 1024;
const SKILLS = ".harness/skills/";
const MANIFESTS = ["package.json", "cargo.toml", "pyproject.toml", "go.mod", "pom.xml", "build.gradle", "build.gradle.kts", "composer.json", "gemfile"];
/** Files that a coding agent reads as rules. A module can have its own AGENTS.md (REPO-7), so it is not in the list. */
const OTHER_RULES = [
  "**/CLAUDE.md", "**/CLAUDE.local.md", "**/.claude/rules/**", "**/GEMINI.md", "**/AGENT.md", "**/.cursorrules", "**/.cursor/rules/**", "**/.windsurfrules",
  "**/.windsurf/rules/**", "**/.clinerules", "**/.clinerules/**", ".github/copilot-instructions.md", ".github/instructions/**", "**/.junie/guidelines.md",
];

export interface AuditItem {
  readonly name: string;
  /** One point for each satisfied rule. */
  readonly score: number;
  readonly missing: readonly { rule: number; reason: string }[];
}
export interface Audit {
  readonly commit: string;
  readonly items: readonly AuditItem[];
}

/** Reads one commit and executes nothing. There is no total: the items cannot be compared (REPO-6). */
export async function auditRepository(a: { readonly repository: string; readonly commit?: string }): Promise<Audit> {
  if (a.commit !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(a.commit)) throw new IncorrectInputError("the commit needs a full SHA, with small letters");
  const git = await GitReader.open(a.repository);
  try {
    const commit = a.commit ?? git.head();
    if (commit === undefined) throw new IncorrectInputError("the repository has no commit");
    const entries = await git.files(commit);
    const read = async (sha: string) => (await git.blob(sha)).subarray(0, MAX_BYTES).toString("utf8");
    const text = async (path: string): Promise<string | undefined> => {
      const e = entries.get(path);
      return isFile(e) ? read(e.sha) : undefined;
    };
    const { checks, problem } = await readChecks(git, commit).then(
      (c) => ({ checks: c, problem: c === undefined ? `${CHECKS_PATH} does not exist` : "" }),
      (e: unknown) => {
        if (e instanceof IncorrectInputError) return { checks: undefined, problem: e.message };
        throw e;
      },
    );
    const rules = await text(RULES_FILE), paths = [...entries.keys()];
    const second: string[] = [];
    for (const [path, e] of entries) {
      if (!OTHER_RULES.some((p) => matchesPath(foldPath(p), foldPath(path)))) continue;
      const content = await read(e.sha);
      // The content of a link is its target.
      if (contentLines(content).length > 0 && !(isFile(e) ? isPointer(content, "AGENTS") : /(?:^|\/)AGENTS\.md$/.test(content))) second.push(path);
    }
    const skills = await Promise.all(paths.filter(isProcedure).map(async (path) => ({ path, name: nameOf(path), sections: sectionsOf((await text(path)) ?? "") })));
    return {
      commit,
      items: [
        domainRules(rules, checks, paths),
        commands(checks, problem, `${rules ?? ""}\n${(await text("README.md")) ?? ""}`),
        conventions(checks, problem, paths, second),
        procedures(skills, rules ?? ""),
      ],
    };
  } finally {
    git.close();
  }
}

/** Each rule gives the reason if it is not satisfied. The order is the order of the table of REPO-13. */
function item(name: string, reasons: readonly (string | undefined)[]): AuditItem {
  const missing = reasons.flatMap((reason, i) => (reason === undefined ? [] : [{ rule: i + 1, reason }]));
  return { name, score: reasons.length - missing.length, missing };
}
const unless = (satisfied: boolean, reason: string) => (satisfied ? undefined : reason);
const none = (list: readonly string[], reason: string) =>
  unless(list.length === 0, `${reason}: ${list.slice(0, 10).join(", ")}${list.length > 10 ? ` and ${list.length - 10} more` : ""}`);

function domainRules(rules: string | undefined, checks: ChecksFile | undefined, paths: readonly string[]): AuditItem {
  const absent = `${RULES_FILE} does not exist, or is not a normal file`;
  if (rules === undefined) return item("domain rules", [absent, absent, absent]);
  const visible = withoutComments(rules), own = paths.filter((p) => p !== RULES_FILE && p.split("/").at(-1) === RULES_FILE);
  const modules = (checks?.modules ?? []).filter((m) => {
    return !own.some((p) => isInModule(m, p)) && ![m.name, ...m.paths.map(folderOf)].some((n) => names(visible, n));
  });
  return item("domain rules", [
    unless(contentLines(rules).length > 0 && !isPointer(rules, "[\\w-]+"), `${RULES_FILE} contains no text, or only a pointer`),
    unless((sectionsOf(rules).get("domain rules") ?? []).length > 0, `${RULES_FILE} has no section "Domain rules" that contains a rule`),
    none(modules.map((m) => m.name), `these modules have no ${RULES_FILE}, and the root file does not name them`),
  ]);
}

function commands(checks: ChecksFile | undefined, problem: string, documents: string): AuditItem {
  if (checks === undefined) return item("build and test commands", [problem, problem, problem]);
  const flat = (s: string) => s.replace(/\s+/g, " ");
  const visible = flat(withoutComments(documents));
  const all = [...checks.checks, ...checks.modules.flatMap((m) => m.checks)];
  return item("build and test commands", [
    undefined, // A file that is valid contains one check or more.
    unless(checks.setup.length > 0, `${CHECKS_PATH} contains no setup command`),
    none(all.filter((c) => !names(visible, flat(c.run.join(" ")))).map((c) => c.id), `${RULES_FILE} and README.md do not contain the command of these checks`),
  ]);
}

function conventions(checks: ChecksFile | undefined, problem: string, paths: readonly string[], second: readonly string[]): AuditItem {
  // With no modules, the full repository is one module.
  const modules = checks === undefined || checks.modules.length === 0 ? undefined : checks.modules;
  const outside = paths.filter((p) => p.includes("/") && MANIFESTS.includes(foldPath(p).split("/").at(-1) ?? "") && modules?.some((m) => isInModule(m, p)) === false);
  const isTest = (p: string) => checks?.test_files.some((t) => matchesPath(foldPath(t), foldPath(p))) === true;
  const tests = paths.filter(isTest);
  const untested = modules === undefined ? (tests.length > 0 ? [] : ["the full repository"]) : modules.filter((m) => !tests.some((p) => isInModule(m, p))).map((m) => m.name);
  return item("the same conventions in each module", [
    checks === undefined ? problem : none(outside, `these manifests are not in a module of ${CHECKS_PATH}`),
    checks === undefined ? problem : none(untested, "these modules have no test files"),
    none(second, `these files contain their own rules; move the rules to ${RULES_FILE}`),
  ]);
}

function procedures(skills: readonly { path: string; name: string; sections: Map<string, string[]> }[], rules: string): AuditItem {
  if (skills.length === 0) {
    const absent = `${SKILLS} contains no procedure`;
    return item("procedures", [absent, absent, absent]);
  }
  const visible = withoutComments(rules);
  const complete = (s: Map<string, string[]>) => ["when to use", "steps"].every((t) => (s.get(t) ?? []).length > 0);
  return item("procedures", [
    undefined,
    none(skills.filter((s) => !complete(s.sections)).map((s) => s.path), 'these procedures do not have the sections "When to use" and "Steps"'),
    none(skills.filter((s) => !names(visible, s.name)).map((s) => s.name), `${RULES_FILE} does not name these procedures`),
  ]);
}

/** `.harness/skills/<name>.md` or `.harness/skills/<name>/SKILL.md`. */
const isProcedure = (path: string) => /^\.harness\/skills\/(?:(?!README\.md$)[^/]+\.md|[^/]+\/SKILL\.md)$/.test(path);
const nameOf = (path: string) => (path.slice(SKILLS.length).split("/")[0] ?? "").replace(/\.md$/, "");
/** The part of a pattern before the first `*` or `?`. */
const folderOf = (pattern: string) => pattern.split("/").slice(0, Math.max(0, pattern.split("/").findIndex((p) => /[*?]/.test(p))) || undefined).join("/");

/** True if the text contains the name as full words. The caller removes the comments: init writes examples in them. */
function names(text: string, name: string): boolean {
  if (name === "" || /^[*?]/.test(name)) return false;
  return new RegExp(`(?<![\\w-])${name.replaceAll(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")}(?![\\w-])`).test(text);
}

/** Removes the parts that a reader does not see: comments, and definitions of links such as `[//]: # (text)`. */
const withoutComments = (text: string) => text.replaceAll(/<!--[\s\S]*?(?:-->|$)/g, "").replaceAll(/^ {0,3}\[[^\]\n]+\]:.*$/gm, "");
const contentLines = (text: string) => withoutComments(text).split("\n").map((l) => l.trim()).filter((l) => l !== "" && !/^#{1,6}(?:\s|$)/.test(l));

/** One line that only names a different file. A sentence with a rule is not a pointer. */
function isPointer(text: string, file: string): boolean {
  const lines = withoutComments(text).split("\n").map((l) => l.trim()).filter((l) => l !== "");
  return lines.length === 1 && (lines[0] ?? "").length < 300 && new RegExp(`^(?:(?:see|read|follow|use)\\s+(?:the\\s+)?(?:file\\s+)?)?(?:@|\`|\\[[^\\]]*\\]\\()?[\\w./-]*?${file}\\.md[\`)]?(?:\\s+(?:first|for\\s+(?:(?:the|all)\\s+)?rules))?\\.?$`, "i").test(lines[0] ?? "");
}

/** Without the closing `#`. No regular expression: its time could increase with the square of the length. */
function titleOf(text: string): string {
  let end = text.trimEnd().length;
  while (text[end - 1] === "#") end--;
  return text.slice(0, end).trim();
}

/** The text below each heading, with the headings of a lower level in it. A heading in a code block is text. */
function sectionsOf(text: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let open: { level: number; lines: string[] }[] = [];
  let fence: string | undefined;
  for (const line of withoutComments(text).split("\n")) {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1];
    if (mark !== undefined && (fence === undefined || fence === mark)) fence = fence === undefined ? mark : undefined;
    const level = fence === undefined ? /^#{1,6}(?=\s)/.exec(line)?.[0].length : undefined;
    if (level === undefined) {
      if (line.trim() !== "" && mark === undefined) for (const s of open) s.lines.push(line.trim());
      continue;
    }
    const lines: string[] = [];
    open = [...open.filter((s) => s.level < level), { level, lines }];
    // The first section with a title counts, unless it is empty.
    const key = titleOf(line.slice(level)).toLowerCase();
    if ((sections.get(key) ?? []).length === 0) sections.set(key, lines);
  }
  return sections;
}
