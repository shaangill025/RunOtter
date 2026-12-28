import { createHmac, timingSafeEqual } from "node:crypto";
import { type AgentTokenRequest, type Claims, type IdentityPort, canonicalJson, excessPermissions, zClaims } from "../../src/index.ts";
import type { IdentitySubject } from "../suites/identity.ts";

/** Not a secret: this key protects nothing. The key storage of the local issuer is an open question of SPEC.md. */
const FAKE_KEY = "fake-signing-key-for-tests";
const mac = (body: string) => createHmac("sha256", FAKE_KEY).update(body).digest();

function sign(claims: unknown): string {
  const body = Buffer.from(canonicalJson(claims)).toString("base64url");
  return `${body}.${mac(body).toString("base64url")}`;
}

class FakeIdentity implements IdentityPort {
  validate(token: string, now: number): ReturnType<IdentityPort["validate"]> {
    const [body, signature, ...more] = token.split(".");
    if (!body || !signature || more.length > 0) return Promise.resolve({ ok: false, reason: "malformed" });
    const given = Buffer.from(signature, "base64url");
    const correct = mac(body);
    // The signature first: data without a correct signature is not read.
    if (given.length !== correct.length || !timingSafeEqual(given, correct)) return Promise.resolve({ ok: false, reason: "signature" });
    const claims = zClaims.safeParse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
    if (!claims.success) return Promise.resolve({ ok: false, reason: "claims" });
    if (now >= claims.data.expires_at) return Promise.resolve({ ok: false, reason: "expired" });
    return Promise.resolve({ ok: true, claims: claims.data });
  }

  async issueAgentToken(personToken: string, request: AgentTokenRequest, now: number): ReturnType<IdentityPort["issueAgentToken"]> {
    const person = await this.validate(personToken, now);
    if (!person.ok) return person;
    if (person.claims.kind !== "person") return { ok: false, reason: "claims" };
    if (excessPermissions(person.claims, request).length > 0) return { ok: false, reason: "excess-permissions" };
    const claims: Claims = zClaims.parse({
      kind: "agent", subject: request.agent_id, org_id: person.claims.org_id, team_ids: request.team_ids, roles: request.roles,
      scope: request.scope, expires_at: request.expires_at, run_id: request.run_id, started_by: person.claims.subject,
    });
    return { ok: true, token: sign(claims) };
  }
}

export function makeFakeIdentity(): IdentitySubject {
  return { identity: new FakeIdentity(), sign };
}
