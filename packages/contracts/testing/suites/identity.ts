import assert from "node:assert/strict";
import type { AgentTokenRequest, IdentityPort, PersonClaims } from "../../src/index.ts";
import { type ContractSuite, contractCase } from "../contract.ts";

export interface IdentitySubject {
  readonly identity: IdentityPort;
  /** Signs data as the issuer does, also if the data is not a valid claim set. */
  readonly sign: (claims: unknown) => string;
}

const NOW = 1_800_000_000;
const PERSON: PersonClaims = {
  kind: "person", subject: "me", org_id: "my-co", team_ids: ["core"], roles: ["requester", "approver", "operator"], scope: ["runs"], expires_at: NOW + 3600,
};
const REQUEST: AgentTokenRequest = {
  agent_id: "agent-own-loop", run_id: "0042", team_ids: ["core"], roles: ["requester"], scope: ["runs"], expires_at: NOW + 600,
};

export const identitySuite: ContractSuite<IdentitySubject> = {
  port: "identity",
  cases: [
    contractCase("IDN-1 gives the claims of a valid token", async ({ identity, sign }) => {
      assert.deepEqual(await identity.validate(sign(PERSON), NOW), { ok: true, claims: PERSON });
    }),
    contractCase("IDN-3 refuses an expired token, at the expiry time itself too", async ({ identity, sign }) => {
      assert.deepEqual(await identity.validate(sign(PERSON), NOW + 3600), { ok: false, reason: "expired" });
      assert.equal((await identity.validate(sign(PERSON), NOW + 3599)).ok, true);
    }),
    contractCase("IDN-3 refuses a changed token and text that is not a token", async ({ identity, sign }) => {
      const token = sign(PERSON);
      const [body, signature] = [sign({ ...PERSON, subject: "other" }), token];
      const parts = body.split(".");
      const mixed = [...parts.slice(0, -1), signature.split(".").at(-1)].join(".");
      assert.deepEqual(await identity.validate(mixed, NOW), { ok: false, reason: "signature" });
      for (const text of ["", "x", "a.b", "..."]) assert.equal((await identity.validate(text, NOW)).ok, false);
    }),
    contractCase("IDN-3 refuses a signed token with an absent claim", async ({ identity, sign }) => {
      for (const key of Object.keys(PERSON)) {
        const rest = Object.fromEntries(Object.entries(PERSON).filter(([k]) => k !== key));
        assert.deepEqual(await identity.validate(sign(rest), NOW), { ok: false, reason: "claims" }, key);
      }
    }),
    contractCase("IDN-2 an agent token names the run and the person, and an agent is never an approver", async ({ identity, sign }) => {
      const r = await identity.issueAgentToken(sign(PERSON), REQUEST, NOW);
      assert.ok(r.ok);
      const v = await identity.validate(r.token, NOW);
      assert.ok(v.ok && v.claims.kind === "agent");
      assert.deepEqual([v.claims.run_id, v.claims.started_by, v.claims.org_id, v.claims.subject], ["0042", "me", "my-co", "agent-own-loop"]);
      assert.deepEqual(await identity.issueAgentToken(sign(PERSON), { ...REQUEST, roles: ["approver"] }, NOW), { ok: false, reason: "excess-permissions" });
      assert.deepEqual(await identity.validate(sign({ ...v.claims, roles: ["approver"] }), NOW), { ok: false, reason: "claims" });
    }),
    contractCase("ORG-4 an agent cannot have more permissions than the person", async ({ identity, sign }) => {
      for (const more of [{ team_ids: ["core", "web"] }, { roles: ["policy-owner" as const] }, { scope: ["admin"] }, { expires_at: NOW + 7200 }])
        assert.deepEqual(await identity.issueAgentToken(sign(PERSON), { ...REQUEST, ...more }, NOW), { ok: false, reason: "excess-permissions" });
    }),
    contractCase("ORG-4 an agent token cannot make a different agent token", async ({ identity, sign }) => {
      const r = await identity.issueAgentToken(sign(PERSON), REQUEST, NOW);
      assert.ok(r.ok);
      assert.deepEqual(await identity.issueAgentToken(r.token, REQUEST, NOW), { ok: false, reason: "claims" });
    }),
  ],
};
