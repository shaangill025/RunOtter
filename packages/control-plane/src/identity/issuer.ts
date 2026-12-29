// @req IDN-1, IDN-3, SEC-2, ORG-9
import { type AgentTokenRequest, type Claims, type IdentityPort, type Organization, type TokenRefusal, type TokenScope, canonicalJson, excessPermissions, zClaims } from "@harness/contracts";
import { ConfigurationError } from "../errors.ts";
import { rolesOf, teamsOf } from "../org/organization.ts";
import type { SigningKey, VerifyingKey } from "./key.ts";

const encode = (data: unknown) => Buffer.from(canonicalJson(data)).toString("base64url");
/** The full header is compared. The validator never selects an algorithm from a token. */
const headerOf = (key: VerifyingKey) => encode({ alg: "EdDSA", kid: key.id, typ: "JWT" });

const MAX_TOKEN_LENGTH = 16_384;

/** Signs each data, also claims that are not valid: `validate` must refuse them. Only the issuer and its tests use it. */
export function signToken(key: SigningKey, claims: unknown): string {
  const data = `${headerOf(key)}.${encode(claims)}`;
  return `${data}.${key.sign(data).toString("base64url")}`;
}

/** The bytes, or undefined if the text is not their only form. The decoder of Node ignores incorrect characters. */
function decode(text: string): Buffer | undefined {
  const bytes = Buffer.from(text, "base64url");
  return bytes.toString("base64url") === text ? bytes : undefined;
}

/** In this order: signature, claims, time. Data with no correct signature is not read. `now` is in seconds. */
export function validateToken(key: VerifyingKey, token: string, now: number): { ok: true; claims: Claims } | { ok: false; reason: TokenRefusal } {
  const no = (reason: TokenRefusal) => ({ ok: false as const, reason });
  // The time of a request must be a number: with NaN, no token would be too old.
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH || !Number.isFinite(now)) return no("malformed");
  const [header, body, signature, ...more] = token.split(".");
  if (!header || !body || !signature || more.length > 0) return no("malformed");
  const given = decode(signature);
  if (header !== headerOf(key) || given === undefined || !key.verifies(`${header}.${body}`, given)) return no("signature");
  let data: unknown;
  try {
    data = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return no("claims");
  }
  const claims = zClaims.safeParse(data);
  if (!claims.success) return no("claims");
  return now >= claims.data.expires_at ? no("expired") : { ok: true, claims: claims.data };
}

/**
 * The local token issuer. A token shows only that a process can read the folder of the key. It does not show that a person
 * typed the command: each program with the permissions of the user can make a token. An agent in the container cannot.
 */
export class LocalIdentity implements IdentityPort {
  readonly #key: SigningKey;

  constructor(key: SigningKey) {
    this.#key = key;
  }

  validate(token: string, now: number): ReturnType<IdentityPort["validate"]> {
    return Promise.resolve(validateToken(this.#key, token, now));
  }

  async issueAgentToken(personToken: string, request: AgentTokenRequest, now: number): ReturnType<IdentityPort["issueAgentToken"]> {
    const person = await this.validate(personToken, now);
    if (!person.ok) return person;
    if (person.claims.kind !== "person") return { ok: false, reason: "claims" };
    if (excessPermissions(person.claims, request).length > 0) return { ok: false, reason: "excess-permissions" };
    const claims = zClaims.safeParse({
      kind: "agent", subject: request.agent_id, org_id: person.claims.org_id, team_ids: request.team_ids, roles: request.roles,
      scope: request.scope, expires_at: request.expires_at, run_id: request.run_id, started_by: person.claims.subject,
    });
    // A token that is too old at its start is an error of the caller.
    if (!claims.success || claims.data.expires_at <= now) return { ok: false, reason: "claims" };
    return { ok: true, token: signToken(this.#key, claims.data) };
  }

  /** The teams and the roles come from `org.yaml`. `seconds` is the life of the token. */
  issuePersonToken(org: Organization, request: PersonTokenRequest, now: number): string {
    const { subject, scope, seconds = COMMAND_SECONDS } = request;
    if (!Object.hasOwn(org.roles, subject)) throw new ConfigurationError(`the person ${subject} is not in org.yaml`);
    if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_SECONDS) throw new ConfigurationError(`the life of a token must be from 1 to ${MAX_SECONDS} seconds`);
    return signToken(this.#key, zClaims.parse({
      kind: "person", subject, org_id: org.org, team_ids: teamsOf(org, subject), roles: rolesOf(org, subject), scope, expires_at: now + seconds,
    }));
  }
}

/** The life of the token for one command. */
export const COMMAND_SECONDS = 300;
/** `harness run` needs a token that lives as long as one engine session. A longer session needs a new one. */
export const MAX_SECONDS = 12 * 3600;

export interface PersonTokenRequest {
  readonly subject: string;
  /** Only the scopes that the command needs (SEC-2). */
  readonly scope: readonly TokenScope[];
  readonly seconds?: number;
}
