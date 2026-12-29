// @req SEC-1, SEC-2, ORG-4, ORG-5, ORG-6, ORG-10, POL-1, POL-4, POL-15
import {
  AGENT_SCOPES, type Action, type ApiRefusal, type ApiResult, COMMAND_RULES, type Claims, type CompileInput, type ControlPlaneClient, type DecisionInput,
  type GateDecision, type IdentityPort, type Organization, PAYLOADS, type PersonClaims, type PolicySnapshot, type PublicationDecisionInput, type Revocation,
  type TokenScope, activeWaiver, excessPermissions, zAction, zCommit, zId, zPhase, zPolicySnapshot, zText,
} from "@harness/contracts";
import { ConfigurationError } from "../errors.ts";
import { currentPerson, rolesOf, teamsOf } from "../org/organization.ts";
import { type ScopedLayer, compile, readLayer } from "../policy/compile.ts";
import { evaluate } from "../policy/evaluate.ts";

type No = { readonly ok: false; readonly reason: ApiRefusal; readonly detail?: string };
const no = (reason: ApiRefusal, detail?: string): No => ({ ok: false, reason, ...(detail === undefined ? {} : { detail }) });
const yes = <T>(value: T) => ({ ok: true as const, value });

export interface ControlPlaneParts {
  readonly identity: IdentityPort;
  /** Called for each request: a changed role or waiver applies at once. */
  readonly organization: () => Organization;
  /** Called only for a compilation. The snapshot of a run never reads these files again (POL-15). */
  readonly layers: (org: Organization, team: string) => readonly ScopedLayer[];
  /** In milliseconds. */
  readonly now: () => number;
}

type Kind = Claims["kind"];
type Of<K extends Kind> = Extract<Claims, { kind: K }>;

/**
 * The API of the control plane, in the process of the command (ORG-8). The first step of each request is the token. A
 * refused token gives no more information. An error of the configuration is a rejection, and the caller must read it as deny.
 */
export class LocalControlPlane implements ControlPlaneClient {
  readonly #parts: ControlPlaneParts;

  constructor(parts: ControlPlaneParts) {
    this.#parts = parts;
  }

  async #claims<K extends Kind>(token: string, kind: K, scope: TokenScope | undefined): Promise<{ ok: true; claims: Of<K>; org: Organization } | No> {
    const r = await this.#parts.identity.validate(token, Math.floor(this.#parts.now() / 1000));
    if (!r.ok) return no("token");
    const org = this.#parts.organization();
    if (r.claims.org_id !== org.org) return no("token");
    if (r.claims.kind !== kind || (scope !== undefined && !r.claims.scope.includes(scope))) return no("scope");
    return { ok: true, claims: r.claims as Of<K>, org };
  }

  /** The person who starts or publishes a run. The role can have ended after the token was made. */
  async #requester(token: string, scope: TokenScope): Promise<{ ok: true; person: PersonClaims; org: Organization } | No> {
    const c = await this.#claims(token, "person", scope);
    if (!c.ok) return c;
    const person = currentPerson(c.org, c.claims);
    return person.roles.includes("requester") ? { ok: true, person, org: c.org } : no("role");
  }

  async compilePolicy(token: string, input: CompileInput): Promise<ApiResult<PolicySnapshot>> {
    const c = await this.#requester(token, "run.start");
    if (!c.ok) return c;
    const { team_id, repository, commit, policy_text } = input;
    if (!zText.safeParse(repository).success || !zCommit.safeParse(commit).success || typeof policy_text !== "string") return no("invalid", "the repository, the full SHA, or the policy text is not correct");
    if (!c.person.team_ids.includes(team_id)) return no("role");
    // A different team can have a weaker policy, so the caller cannot select it for a repository of the list.
    const entry = c.org.repositories.find((r) => r.id === repository);
    if (entry !== undefined && entry.team !== team_id) return no("invalid", `the repository ${repository} is not a repository of the team ${team_id}`);
    const shared = this.#parts.layers(c.org, team_id);
    try {
      return yes(compile([...shared, readLayer(policy_text, "repository", `the policy of ${repository} in the commit ${commit.slice(0, 12)}`)]));
    } catch (e) {
      if (e instanceof ConfigurationError) return no("invalid", e.message);
      throw e;
    }
  }

  async decide(agentToken: string, input: DecisionInput): Promise<ApiResult<GateDecision>> {
    const c = await this.#claims(agentToken, "agent", "gate.decide");
    if (!c.ok) return c;
    // An agent of one run must not act for a different run (SEC-2).
    if (c.claims.run_id !== input.run_id) return no("scope");
    // The permissions of an agent end with the ones of the person who started the run (ORG-4).
    const { started_by: person, team_ids } = c.claims;
    if (!rolesOf(c.org, person).includes("requester") || team_ids.length === 0 || !team_ids.every((t) => teamsOf(c.org, person).includes(t))) return no("role");
    const phase = zPhase.safeParse(input.phase);
    if (!phase.success || typeof input.secret_found !== "boolean") return no("invalid", "the phase or the result of the secret scan is not correct");
    return decisionFor(input, { phase: phase.data, secretFound: input.secret_found });
  }

  async decidePublication(personToken: string, input: PublicationDecisionInput): Promise<ApiResult<GateDecision>> {
    const c = await this.#requester(personToken, "run.publish");
    if (!c.ok) return c;
    if (!zId.safeParse(input.run_id).success || !zCommit.safeParse(input.candidate_sha).success) return no("invalid", "the run ID or the candidate commit is not correct");
    const { action } = input as { action?: Partial<Action> };
    if (action?.kind !== "git.push" && action?.kind !== "pr.open") return no("invalid", "the publication can only push a branch and open a PR");
    return decisionFor(input, { secretFound: false });
  }

  async authorize(token: string, { command, team_id, requester }: Parameters<ControlPlaneClient["authorize"]>[1]): ReturnType<ControlPlaneClient["authorize"]> {
    const rule = Object.hasOwn(COMMAND_RULES, command) ? COMMAND_RULES[command] : undefined;
    const c = await this.#claims(token, "person", rule?.scope);
    if (!c.ok) return c;
    if (rule === undefined) return no("invalid", "the command is not known");
    // An empty requester is different from each person, so the rule of ORG-5 would not apply.
    if (requester !== undefined && !zId.safeParse(requester).success) return no("invalid", "the requester of the run is not correct");
    const person = currentPerson(c.org, c.claims);
    if (!person.team_ids.includes(team_id)) return no("role");
    const own = requester === person.subject;
    const hasRole = rule.roles.length === 0 || rule.roles.some((r) => person.roles.includes(r));
    if (rule.own === "necessary" ? !own || !hasRole : !hasRole && !(rule.own === "sufficient" && own)) return no("role");
    // Without the requester, the rule of ORG-5 cannot be examined.
    if (rule.differs && requester === undefined) return no("invalid", "the requester of the run is not given");
    if (!rule.differs || !own) return yes({ actor_id: person.subject });
    const name = "approver-differs-from-requester";
    const waiver = activeWaiver(c.org, name, this.#parts.now());
    if (waiver !== undefined) return yes({ actor_id: person.subject, waiver });
    const ended = c.org.exceptions.find((e) => e.waived);
    return no("approver-is-requester", ended === undefined ? `there is no waiver for the rule ${name}` : `the waiver of ${ended.owner} for the rule ${name} ended after ${ended.expires} (UTC)`);
  }

  async issueAgentToken(token: string, request: Parameters<ControlPlaneClient["issueAgentToken"]>[1]): ReturnType<ControlPlaneClient["issueAgentToken"]> {
    const c = await this.#requester(token, "run.start");
    if (!c.ok) return c;
    const lists = [request.scope, request.team_ids, request.roles];
    if (!lists.every((l) => Array.isArray(l))) return no("invalid");
    // With no team, the end of the membership of the person would have no effect on the token.
    if (request.team_ids.length === 0) return no("invalid", "an agent token needs a team");
    if (request.scope.some((s) => !(AGENT_SCOPES as readonly string[]).includes(s)) || excessPermissions(c.person, request).length > 0) return no("excess-permissions");
    const r = await this.#parts.identity.issueAgentToken(token, request, Math.floor(this.#parts.now() / 1000));
    if (r.ok) return yes({ token: r.token });
    return no(r.reason === "excess-permissions" ? r.reason : r.reason === "claims" ? "invalid" : "token");
  }
}

/** Reads the common input as data. A value that is not valid gives no decision, and the caller then refuses the action. */
function decisionFor(input: DecisionInput | PublicationDecisionInput, context: { phase?: DecisionInput["phase"]; secretFound: boolean }): ApiResult<GateDecision> {
  const action = zAction.safeParse(input.action), policy = zPolicySnapshot.safeParse(input.policy), engine = zId.safeParse(input.engine);
  if (!action.success) return no("invalid", "the action is not correct");
  if (!policy.success) return no("invalid", "the policy is not a snapshot with its own hash");
  if (!engine.success) return no("invalid", "the engine is not correct");
  const revocations: Revocation[] = [];
  if (!Array.isArray(input.revocations)) return no("invalid", "the revocations are not a list");
  for (const x of input.revocations) {
    const r = PAYLOADS["revocation.added"].safeParse(x);
    if (!r.success) return no("invalid", "a revocation is not correct");
    revocations.push(r.data);
  }
  return yes(evaluate(action.data, { ...context, layers: policy.data.layers, engine: engine.data, revocations }));
}
