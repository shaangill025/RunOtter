import {
  AGENT_SCOPES, type Action, type ApiRefusal, type ApiResult, COMMAND_RULES, type Claims, type CompileInput, type ControlPlaneClient,
  type DecisionInput, type DecisionValue, type GateDecision, type Organization, type PolicySnapshot, type PublicationDecisionInput, type Revocation,
  type TokenScope, activeWaiver, defaultDecision, excessPermissions, exclusionOf, exclusionRuleId, isAtLeast, isProtectedPath, matchesRule, policyFormat,
} from "../../src/index.ts";
import type { ControlPlaneSubject } from "../suites/control-plane.ts";
import { START, makePolicy } from "../samples.ts";
import { makeFakeIdentity } from "./identity.ts";

const no = (reason: ApiRefusal, detail?: string) => ({ ok: false as const, reason, ...(detail === undefined ? {} : { detail }) });
const yes = <T>(value: T) => ({ ok: true as const, value });

/** The decision table of the plan, with the first line that applies. */
export function sampleDecision(action: Action, policy: PolicySnapshot, revocations: readonly Revocation[], session: { readonly engine: string; readonly phase?: DecisionInput["phase"] }, secretFound = false): GateDecision {
  const deny = (rule_id: string): GateDecision => ({ decision: "deny", rule_id });
  const { kind, resolution } = action;
  // A layer can make the class more strict, and never less strict (POL-20).
  const actionClass = policy.layers.reduce((c, { policy: { actions } }) => { const own = actions?.[kind]?.class; return own !== undefined && isAtLeast(own, c) ? own : c; }, action.class);
  const path = resolution?.status === "resolved" && resolution.location === "worktree" ? resolution.path : undefined;
  if (kind === "fs.read" && resolution !== undefined) {
    const excluded = exclusionOf(resolution, secretFound);
    if (excluded !== undefined) return deny(exclusionRuleId(excluded));
  }
  if (kind === "fs.write" || kind === "fs.delete") {
    if (path === undefined) return deny(`baseline.${kind}.path`);
    if (isProtectedPath(path)) return deny(`baseline.${kind}.protected`);
  }
  if (session.phase === "planning" && actionClass !== "read") return deny(`phase.planning.${kind}`);
  const target = path ?? action.target;
  for (const { revocation_id, effect } of revocations)
    if (effect.type === "remove-engine" && effect.engine === session.engine) return deny(`revocation.${revocation_id}`);
  for (const { revocation_id, effect } of revocations)
    if (effect.type === "deny" && effect.action === kind && effect.patterns.some((p) => matchesRule(kind, p, target, "deny"))) return deny(`revocation.${revocation_id}`);
  for (const decision of ["deny", "ask", "allow"] as const satisfies readonly DecisionValue[]) {
    if (decision === "allow" && actionClass === "destructive") continue;
    for (const { scope, policy: layer } of policy.layers)
      for (const p of layer.actions?.[kind]?.[decision] ?? []) if (matchesRule(kind, p, target, decision)) return { decision, rule_id: `${scope}.${kind}.${decision}.${p}` };
  }
  return defaultDecision(kind, path !== undefined);
}

/** Not a control plane: its tokens have a key that everyone knows. */
export class FakeControlPlane implements ControlPlaneClient {
  readonly #identity = makeFakeIdentity().identity;
  organization: Organization;
  now = START;

  constructor(organization: Organization) {
    this.organization = organization;
  }

  async #claims(token: string, scope: TokenScope): Promise<{ ok: true; claims: Claims } | { ok: false; reason: ApiRefusal }> {
    const r = await this.#identity.validate(token, Math.floor(this.now / 1000));
    if (!r.ok) return no("token");
    return r.claims.scope.includes(scope) ? r : no("scope");
  }

  async compilePolicy(token: string, input: CompileInput): Promise<ApiResult<PolicySnapshot>> {
    const c = await this.#claims(token, "run.start");
    if (!c.ok) return c;
    if (c.claims.kind !== "person" || !c.claims.team_ids.includes(input.team_id)) return no("role");
    try {
      const policy = policyFormat.read(JSON.parse(input.policy_text));
      return yes(makePolicy({ tier: policy.tier ?? 0, layers: [{ scope: "repository", policy }] }));
    } catch (e) {
      return no("invalid", e instanceof Error ? e.message : String(e));
    }
  }

  async decide(agentToken: string, i: DecisionInput): Promise<ApiResult<GateDecision>> {
    const c = await this.#claims(agentToken, "gate.decide");
    if (!c.ok) return c;
    if (c.claims.kind !== "agent" || c.claims.run_id !== i.run_id) return no("scope");
    return yes(sampleDecision(i.action, i.policy, i.revocations, i, i.secret_found));
  }

  async decidePublication(personToken: string, i: PublicationDecisionInput): Promise<ApiResult<GateDecision>> {
    const c = await this.#claims(personToken, "run.publish");
    if (!c.ok) return c;
    if (c.claims.kind !== "person") return no("scope");
    if (i.action.kind !== "git.push" && i.action.kind !== "pr.open") return no("invalid");
    return yes(sampleDecision(i.action, i.policy, i.revocations, { engine: i.engine }));
  }

  async authorize(token: string, { command, team_id, requester }: Parameters<ControlPlaneClient["authorize"]>[1]): ReturnType<ControlPlaneClient["authorize"]> {
    const rule = COMMAND_RULES[command];
    const c = await this.#claims(token, rule.scope);
    if (!c.ok) return c;
    const { claims } = c;
    if (claims.kind !== "person") return no("scope");
    if (!claims.team_ids.includes(team_id)) return no("role");
    const own = requester === claims.subject;
    const hasRole = rule.roles.length === 0 || rule.roles.some((r) => claims.roles.includes(r));
    if (rule.own === "necessary" ? !own || !hasRole : !hasRole && !(rule.own === "sufficient" && own)) return no("role");
    // A command that needs the rule of ORG-5 must name the requester: without it, the rule cannot be examined.
    if (rule.differs && requester === undefined) return no("invalid");
    if (!rule.differs || !own) return yes({ actor_id: claims.subject });
    const waiver = activeWaiver(this.organization, "approver-differs-from-requester", this.now);
    return waiver === undefined ? no("approver-is-requester") : yes({ actor_id: claims.subject, waiver });
  }

  async issueAgentToken(token: string, request: Parameters<ControlPlaneClient["issueAgentToken"]>[1]): ReturnType<ControlPlaneClient["issueAgentToken"]> {
    const c = await this.#claims(token, "run.start");
    if (!c.ok) return c;
    if (c.claims.kind !== "person") return no("scope");
    if (request.scope.some((s) => !(AGENT_SCOPES as readonly string[]).includes(s)) || excessPermissions(c.claims, request).length > 0) return no("excess-permissions");
    const r = await this.#identity.issueAgentToken(token, request, Math.floor(this.now / 1000));
    return r.ok ? yes({ token: r.token }) : no("token");
  }
}

export function makeFakeControlPlane(organization: Organization): ControlPlaneSubject {
  const client = new FakeControlPlane(organization);
  const { sign } = makeFakeIdentity();
  return {
    client,
    personToken: (over) => {
      const subject = over?.subject ?? "me";
      return sign({
        kind: "person", subject, org_id: organization.org, team_ids: organization.teams.filter((t) => t.members.includes(subject)).map((t) => t.id),
        roles: organization.roles[subject] ?? [], scope: over?.scope ?? ["run.start", "run.command", "gate.decide", "run.publish", "run.read", "policy.revoke"],
        expires_at: Math.floor(client.now / 1000) + (over?.seconds ?? 300),
      });
    },
    setTime: (now) => { client.now = now; },
    now: () => client.now,
  };
}
