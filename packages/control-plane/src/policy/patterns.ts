// @req POL-17, POL-19
import { ACTION_KINDS, type ActionKind, type DecisionValue, type PolicyLayer, type Revocation, isHostName, matchesRule, zRepoPath } from "@harness/contracts";
import { ConfigurationError } from "../errors.ts";

/**
 * True for a full host name. `https://evil.com` ends with `.com`, but it is not equal to `evil.com`,
 * so a target with a different form could go around a deny rule.
 */
const isPlainHost = (target: string) => isHostName(target.toLowerCase().replace(/\.$/, ""));

/** True for the short name of a branch. git reads `refs/heads/main` and `HEAD:main` as `main`, but a rule for `main` does not match them. */
const isPlainBranch = (target: string) =>
  !/^(?:refs|heads|tags|remotes)\/|^(?:HEAD|@)$/i.test(target) && !/^$|^[-+/.]|[\s:~^?*[\\\p{Cc}\p{Cf}]|\.\.|@\{|\/[/.]|[/.]$|\.lock(?:\/|$)/u.test(target);

/** True if the target has one clear meaning, so the rules can examine it. For a file action, `target` is the resolved path. */
export function isPlainTarget(kind: ActionKind, target: string): boolean {
  switch (kind) {
    case "fs.read":
    case "fs.write":
    case "fs.delete":
      return zRepoPath.safeParse(target).success;
    case "git.commit":
    case "git.push":
    case "pr.open":
      return isPlainBranch(target);
    case "net.fetch":
      return isPlainHost(target);
    case "shell.exec":
    case "mcp.call":
      return target !== "";
  }
}

/**
 * A space or a line end at an end of a name. Such a name can exist, but in a rule it is a mistake, for example of a text
 * block in YAML: ` secret/**` does not match `secret/a`. A branch cannot contain it.
 */
const hasLooseEnd = (kind: ActionKind, pattern: string) => (kind.startsWith("fs.") ? pattern.split("/") : [pattern]).some((p) => p !== p.trim());

/**
 * True if a target exists that the pattern matches and that `isPlainTarget` accepts. With a letter in the place of each
 * wildcard, only the fixed characters of the pattern can make a target not plain, and these are in each target that it matches.
 * False also for a pattern with a loose end.
 */
export function canMatch(kind: ActionKind, pattern: string): boolean {
  const sample = (kind === "net.fetch" ? pattern.replace(/\.+$/, "") : pattern).replaceAll(/[*?]/g, (c) => (c === "?" && (kind === "shell.exec" || kind === "mcp.call") ? c : "x"));
  return !hasLooseEnd(kind, pattern) && isPlainTarget(kind, sample) && matchesRule(kind, pattern, sample, "deny");
}

/** As `matchesRule`. A deny or ask pattern that can never match applies to each target: a rule with no effect must not open an action. */
export const applies = (kind: ActionKind, pattern: string, target: string, effect: DecisionValue): boolean =>
  matchesRule(kind, pattern, target, effect) || (effect !== "allow" && !canMatch(kind, pattern));

const HELP = "Write a path from the root of the repository, or the short name of a branch: with no `/` at the start or the end, no empty part, no `.` or `..` part, no space or line end at an end of a name, and no `refs/`";
const problem = (where: string, kind: ActionKind, pattern: string) => `${where}: the pattern ${JSON.stringify(pattern)} for ${kind} can never match. ${HELP}`;

/** Refuses a layer with a rule that has no effect because of its form (POL-19). */
export function examinePatterns({ actions }: PolicyLayer, where: string): void {
  for (const kind of ACTION_KINDS)
    for (const effect of ["deny", "ask", "allow"] as const)
      for (const p of actions?.[kind]?.[effect] ?? []) if (!canMatch(kind, p)) throw new ConfigurationError(problem(`${where} is not correct: ${effect}`, kind, p));
}

/** The same for a revocation. `harness policy revoke` must call it before it writes the event: the log cannot be corrected later. */
export function examineRevocation({ revocation_id, effect }: Revocation): void {
  if (effect.type !== "deny") return;
  for (const p of effect.patterns) if (!canMatch(effect.action, p)) throw new ConfigurationError(problem(`the revocation ${revocation_id} is not correct`, effect.action, p));
}
