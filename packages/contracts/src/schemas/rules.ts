// @req POL-19, POL-22
import { isHostPattern, matchesHost } from "../formats/hosts.ts";
import { foldPath, matchesPath } from "../formats/paths.ts";
import type { ActionKind, DecisionValue, PathResolution } from "./action.ts";
import { BASELINE_READ_EXCLUSIONS, type ReadExclusionKind } from "./read-exclusions.ts";

/** `*` matches each character, also `/`. All other characters have no special meaning. */
function matchesText(pattern: string, text: string): boolean {
  const [first = "", ...rest] = pattern.split("*");
  const last = rest.pop();
  if (last === undefined) return text === first;
  if (!text.startsWith(first)) return false;
  let from = first.length;
  for (const part of rest) {
    const at = text.indexOf(part, from);
    if (at < 0) return false;
    from = at + part.length;
  }
  return text.length - last.length >= from && text.endsWith(last);
}

/**
 * True if a pattern of a policy rule or of a revocation applies to a target. `target` is the resolved path, the branch,
 * the host, the command, or the tool. A rule for a command is not a control: a command can be written in many ways (POL-16).
 */
export function matchesRule(kind: ActionKind, pattern: string, target: string, effect: DecisionValue): boolean {
  switch (kind) {
    case "fs.read":
    case "fs.write":
    case "fs.delete":
      return matchesPath(pattern, target) || (effect !== "allow" && matchesPath(foldPath(pattern), foldPath(target)));
    case "git.commit":
    case "git.push":
    case "pr.open":
      return matchesPath(pattern, target);
    case "net.fetch":
      // The schemas refuse an incorrect pattern. If one comes here, a rule that refuses applies to each host.
      return isHostPattern(pattern) ? matchesHost(pattern, target) : effect !== "allow";
    case "shell.exec":
    case "mcp.call":
      return matchesText(pattern, target);
  }
}

/** The kind of the mandatory exclusion for `fs.read`, or undefined. An exclusion ignores capital letters; an exception does not. */
export function exclusionOf(resolution: PathResolution, secretFound: boolean): ReadExclusionKind | undefined {
  const path = resolution.status === "resolved" && resolution.location === "worktree" ? resolution.path : undefined;
  return BASELINE_READ_EXCLUSIONS.exclusions.find(({ match }) => {
    switch (match.by) {
      case "resolution-status":
        return resolution.status === match.status;
      case "location":
        return resolution.status === "resolved" && match.locations.includes(resolution.location);
      case "secret-scan":
        return path !== undefined && secretFound;
      case "pattern":
        return path !== undefined && match.patterns.some((p) => matchesPath(foldPath(p), foldPath(path))) && !match.except.some((p) => matchesPath(p, path));
    }
  })?.kind;
}
