// @req POL-1, POL-6, POL-17, POL-19, POL-22
import {
  type Action, type ActionClass, type ActionKind, type DecisionValue, type GateDecision, type Phase, type PolicySnapshot, type Revocation,
  defaultDecision, exclusionOf, exclusionRuleId, isAtLeast, isHostName, isProtectedPath, matchesRule,
} from "@harness/contracts";

/** The context of a decision. Each value comes from the log or from the runtime, never from the agent (POL-6). */
export interface EvaluationContext {
  readonly layers: PolicySnapshot["layers"];
  /** Absent for the publication: no engine operates. */
  readonly phase?: Phase;
  readonly engine: string;
  readonly secretFound: boolean;
  readonly revocations: readonly Revocation[];
}

/** The most strict class of the action and of each layer (POL-20). */
function classOf(action: Action, layers: EvaluationContext["layers"]): ActionClass {
  let strict = action.class;
  for (const { policy } of layers) {
    const own = policy.actions?.[action.kind]?.class;
    if (own !== undefined && isAtLeast(own, strict)) strict = own;
  }
  return strict;
}

/**
 * True for a full host name. `https://evil.com` ends with `.com`, but it is not equal to `evil.com`,
 * so a target with a different form could go around a deny rule.
 */
const isPlainHost = (target: string) => isHostName(target.toLowerCase().replace(/\.$/, ""));

/** True for the short name of a branch. git reads `refs/heads/main` and `HEAD:main` as `main`, but a rule for `main` does not match them. */
const isPlainBranch = (target: string) =>
  !/^(?:refs|heads|tags|remotes)\/|^(?:HEAD|@)$/i.test(target) && !/^[-+/.]|[\s:~^?*[\\\p{Cc}\p{Cf}]|\.\.|@\{|\/\/|[/.]$|\.lock$/u.test(target);

/** The text that the rules examine, or undefined if the target has no clear meaning. Then no rule can permit the action. */
function targetOf({ kind, target, resolution }: Action): string | undefined {
  switch (kind) {
    case "fs.read":
    case "fs.write":
    case "fs.delete":
      // The path that the agent asked for shows nothing: a link can point to a different place.
      return resolution?.status === "resolved" && resolution.location === "worktree" ? resolution.path : undefined;
    case "net.fetch":
      return isPlainHost(target) ? target : undefined;
    case "git.push":
    case "pr.open":
      return isPlainBranch(target) ? target : undefined;
    case "git.commit":
    case "shell.exec":
    case "mcp.call":
      return target;
  }
}

function baseline({ kind, resolution }: Action, secretFound: boolean): string | undefined {
  if (kind === "fs.read") {
    const excluded = resolution === undefined ? "unresolved-path" : exclusionOf(resolution, secretFound);
    return excluded === undefined ? undefined : exclusionRuleId(excluded);
  }
  if (kind !== "fs.write" && kind !== "fs.delete") return undefined;
  if (resolution?.status !== "resolved") return `baseline.${kind}.unresolved-path`;
  if (resolution.location !== "worktree") return `baseline.${kind}.outside-worktree`;
  return isProtectedPath(resolution.path) ? `baseline.${kind}.protected-path` : undefined;
}

function revoked(kind: ActionKind, target: string, c: EvaluationContext): string | undefined {
  return c.revocations.find(({ effect: e }) =>
    e.type === "remove-engine" ? e.engine === c.engine : e.type === "deny" && e.action === kind && e.patterns.some((p) => matchesRule(kind, p, target, "deny")))?.revocation_id;
}

/** The first line of the table in docs/m2/plan-foundation.md that applies. It is a pure function of its input. */
export function evaluate(action: Action, c: EvaluationContext): GateDecision {
  const deny = (rule_id: string): GateDecision => ({ decision: "deny", rule_id });
  const { kind } = action;
  const excluded = baseline(action, c.secretFound);
  if (excluded !== undefined) return deny(excluded);
  const cls = classOf(action, c.layers);
  if (c.phase === "planning" && cls !== "read") return deny(`phase.planning.${kind}`);
  const target = targetOf(action);
  const revocation = revoked(kind, target ?? action.target, c);
  if (revocation !== undefined) return deny(`revocation.${revocation}`);
  // The rules cannot examine this target. The default for it is deny, also for `fs.read` outside the worktree.
  if (target === undefined) return deny(defaultDecision(kind, false).rule_id);
  for (const decision of ["deny", "ask", "allow"] as const satisfies readonly DecisionValue[]) {
    if (decision === "allow" && cls === "destructive") continue;
    for (const { scope, policy } of c.layers) {
      const pattern = policy.actions?.[kind]?.[decision]?.find((p) => matchesRule(kind, p, target, decision));
      if (pattern !== undefined) return { decision, rule_id: `${scope}.${kind}.${decision}.${pattern}` };
    }
  }
  return defaultDecision(kind, true);
}
