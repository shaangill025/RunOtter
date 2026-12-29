// @req SEC-1, SEC-2, ORG-4, ORG-5, ORG-6, ORG-10, RUN-3, POL-15, POL-17, POL-22
import { z } from "zod";
import type { GateDecision } from "../engine/adapter.ts";
import type { Action } from "../schemas/action.ts";
import type { Phase } from "../schemas/common.ts";
import type { AppliedWaiver, Role } from "../schemas/organization.ts";
import type { PolicySnapshot, Revocation } from "../schemas/policy.ts";
import type { AgentTokenRequest } from "./identity.ts";

/** The scope values of a token (SEC-2). An agent token has only `gate.decide`. */
export const TOKEN_SCOPES = ["run.start", "run.command", "gate.decide", "run.publish", "run.read", "policy.revoke"] as const;
export const zTokenScope = z.enum(TOKEN_SCOPES);
export type TokenScope = z.infer<typeof zTokenScope>;
export const AGENT_SCOPES: readonly TokenScope[] = ["gate.decide"];

export const PERSON_COMMANDS = [
  "run", "run-continue", "approve", "revise", "refuse", "decide-allow", "decide-deny", "answer", "stop", "stop-all", "policy-revoke", "read",
] as const;
export type PersonCommand = (typeof PERSON_COMMANDS)[number];

/** Who can use a command (ORG-10). `own`: the person who started the run. `differs`: the rule of ORG-5 applies. */
export const COMMAND_RULES: Readonly<Record<PersonCommand, { readonly scope: TokenScope; readonly roles: readonly Role[]; readonly own?: "sufficient" | "necessary"; readonly differs?: true }>> = {
  run: { scope: "run.start", roles: ["requester"] },
  "run-continue": { scope: "run.start", roles: ["requester"], own: "necessary" },
  approve: { scope: "run.command", roles: ["approver"], differs: true },
  revise: { scope: "run.command", roles: ["approver"] },
  refuse: { scope: "run.command", roles: ["approver"] },
  "decide-allow": { scope: "run.command", roles: ["approver"], differs: true },
  "decide-deny": { scope: "run.command", roles: ["approver"] },
  answer: { scope: "run.command", roles: ["approver"], own: "sufficient" },
  stop: { scope: "run.command", roles: ["operator"], own: "sufficient" },
  "stop-all": { scope: "run.command", roles: ["operator"] },
  "policy-revoke": { scope: "policy.revoke", roles: ["policy-owner"] },
  read: { scope: "run.read", roles: [] },
};

/** A refused token gives no more information (SEC-1). */
export type ApiRefusal = "token" | "scope" | "role" | "approver-is-requester" | "invalid" | "excess-permissions";
export type ApiResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: ApiRefusal; readonly detail?: string };

export interface DecisionInput {
  /** The run of the session that asks, from the log. A token of a different run gives `scope` (SEC-2). */
  readonly run_id: string;
  readonly action: Action;
  readonly policy: PolicySnapshot;
  /** From the log. The agent cannot give it (POL-6). */
  readonly phase: Phase;
  /** The engine of the run. If a revocation removed it, each action is denied (POL-17). */
  readonly engine: string;
  /** The secret scan found a secret in this file (POL-22). */
  readonly secret_found: boolean;
  readonly revocations: readonly Revocation[];
}

/** It has no phase: `Phase` names only the work of an engine. */
export interface PublicationDecisionInput {
  readonly run_id: string;
  /** Only `git.push` and `pr.open`. */
  readonly action: Action;
  readonly candidate_sha: string;
  /** The engine that made the commit. If a revocation removed it, the publication is denied also (POL-17). */
  readonly engine: string;
  readonly policy: PolicySnapshot;
  readonly revocations: readonly Revocation[];
}

export interface CompileInput {
  readonly team_id: string;
  readonly repository: string;
  readonly commit: string;
  /** The text of `.harness/policy.yaml` of the target commit. */
  readonly policy_text: string;
}

/** A call that rejects or gives no answer means deny. The caller makes this decision (POL-10). */
export interface ControlPlaneClient {
  compilePolicy(token: string, input: CompileInput): Promise<ApiResult<PolicySnapshot>>;
  /** An action of the agent. The actor comes from the agent token, and the run of the token must be `run_id`. */
  decide(agentToken: string, input: DecisionInput): Promise<ApiResult<GateDecision>>;
  /** `git.push` and `pr.open` of the orchestrator, in `checking`. No engine session exists, so an agent token is refused. */
  decidePublication(personToken: string, input: PublicationDecisionInput): Promise<ApiResult<GateDecision>>;
  /** `requester`: the person who started the run. `team_id`: the team of the run, or of the command. */
  authorize(token: string, input: { readonly command: PersonCommand; readonly team_id: string; readonly requester?: string }): Promise<ApiResult<{ readonly actor_id: string; readonly waiver?: AppliedWaiver }>>;
  issueAgentToken(token: string, request: AgentTokenRequest): Promise<ApiResult<{ readonly token: string }>>;
}
