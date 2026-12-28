// @req IDN-1, IDN-2, IDN-3, ORG-3, ORG-4
import { z } from "zod";
import { zId, zPositive } from "../schemas/common.ts";

export const ROLES = ["requester", "approver", "policy-owner", "operator", "budget-owner"] as const;
export const zRole = z.enum(ROLES);
export type Role = z.infer<typeof zRole>;

const common = {
  subject: zId,
  org_id: zId,
  team_ids: z.array(zId),
  scope: z.array(zId),
  /** Seconds from 1970-01-01, as in a JWT. */
  expires_at: zPositive,
};

export const zClaims = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("person"), roles: z.array(zRole) }),
  z.strictObject({ ...common, kind: z.literal("agent"), roles: z.array(zRole.exclude(["approver"])), run_id: zId, started_by: zId }),
]);
export type Claims = z.infer<typeof zClaims>;
export type PersonClaims = Extract<Claims, { kind: "person" }>;

export type TokenRefusal = "malformed" | "signature" | "claims" | "expired";

export interface AgentTokenRequest {
  readonly agent_id: string;
  readonly run_id: string;
  readonly team_ids: readonly string[];
  readonly roles: readonly Role[];
  readonly scope: readonly string[];
  readonly expires_at: number;
}

/** The permissions of an agent that the person does not have. The result must be empty (ORG-4). */
export function excessPermissions(person: PersonClaims, request: AgentTokenRequest): string[] {
  const more = (name: string, wanted: readonly string[], has: readonly string[]) =>
    wanted.filter((w) => !has.includes(w)).map((w) => `${name}:${w}`);
  return [
    ...more("team", request.team_ids, person.team_ids),
    ...more("role", request.roles, person.roles.filter((r) => r !== "approver")),
    ...more("scope", request.scope, person.scope),
    ...(request.expires_at > person.expires_at ? ["expires_at"] : []),
  ];
}

/** The same for the local token issuer and for an external OIDC provider. `now` is in seconds. */
export interface IdentityPort {
  validate(token: string, now: number): Promise<{ ok: true; claims: Claims } | { ok: false; reason: TokenRefusal }>;
  /** Refuses a token with more permissions than the person who starts the run. */
  issueAgentToken(personToken: string, request: AgentTokenRequest, now: number): Promise<{ ok: true; token: string } | { ok: false; reason: TokenRefusal | "excess-permissions" }>;
}
