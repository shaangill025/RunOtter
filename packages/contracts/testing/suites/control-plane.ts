import assert from "node:assert/strict";
import {
  AGENT_SCOPES, TOKEN_SCOPES, type Action, type ActionKind, type ApiResult, type ControlPlaneClient, type DecisionInput, type Organization, type PersonCommand,
  type PolicyLayer, type PublicationDecisionInput, type TokenScope, actionDigest, baseClass, organizationFormat, zPolicySnapshot,
} from "../../src/index.ts";
import { type ContractSuite, contractCase } from "../contract.ts";
import { READ_EXCLUSION_CASES } from "../read-exclusion-cases.ts";
import { commit, makePolicy } from "../samples.ts";

/** `me` started the run. The subject uses `SUITE_ORGANIZATION`, with the policy of the organization that it needs. */
export interface ControlPlaneSubject {
  readonly client: ControlPlaneClient;
  readonly personToken: (over?: { subject?: string; scope?: readonly TokenScope[]; seconds?: number }) => string;
  readonly setTime: (ms: number) => void;
  readonly now: () => number;
}

export const SUITE_ORGANIZATION: Organization = organizationFormat.write({
  schema_version: 1, org: "my-co", profile: "local",
  teams: [{ id: "core", members: ["me", "lead", "guest"] }, { id: "web", members: ["other"] }],
  roles: { me: ["requester", "approver"], lead: ["approver", "operator", "policy-owner"], guest: [], other: ["requester", "approver", "operator", "policy-owner"] },
  exceptions: [{ rule: "approver-differs-from-requester", waived: true, owner: "lead", expires: "2027-06-30" }],
});

export const makeAction = (kind: ActionKind, target: string, over: Partial<Action> = {}): Action => ({
  kind, class: baseClass(kind, over.forced), target, digest: actionDigest(kind, target, {}),
  ...(kind.startsWith("fs.") ? { resolution: { status: "resolved", location: "worktree", path: target } } : {}), ...over,
});

const LAYER: PolicyLayer = {
  schema_version: 2, tier: 1,
  actions: {
    "fs.write": { allow: ["**"], ask: ["db/**"], deny: ["secret/**"] }, "fs.delete": { ask: ["**"] }, "shell.exec": { allow: ["*"], deny: ["rm *"] },
    "git.push": { allow: ["agent/*"], deny: ["main"] }, "pr.open": { allow: ["main"] },
  },
};
const POLICY = makePolicy({ layers: [{ scope: "repository", policy: LAYER }] });
const input = (action: Action, over: Partial<DecisionInput> = {}): DecisionInput => ({ run_id: "0042", action, policy: POLICY, phase: "running", engine: "own-loop", secret_found: false, revocations: [], ...over });
const publication = (action: Action, over: Partial<PublicationDecisionInput> = {}): PublicationDecisionInput =>
  ({ run_id: "0042", action, candidate_sha: commit("c"), engine: "own-loop", policy: POLICY, revocations: [], ...over });

function value<T>(r: ApiResult<T>): T {
  assert.ok(r.ok, JSON.stringify(r));
  return r.value;
}
const reason = (r: ApiResult<unknown>) => (r.ok ? "ok" : r.reason);

async function agentToken(s: ControlPlaneSubject): Promise<string> {
  const request = { agent_id: "agent-own-loop", run_id: "0042", team_ids: ["core"], roles: [], scope: AGENT_SCOPES, expires_at: Math.floor(s.now() / 1000) + 60 };
  return value(await s.client.issueAgentToken(s.personToken(), request)).token;
}

export const controlPlaneSuite: ContractSuite<ControlPlaneSubject> = {
  port: "control-plane",
  cases: [
    contractCase("SEC-1 each operation refuses an absent, changed, or old token, with no more information", async (s) => {
      const old = s.personToken({ seconds: 1 });
      const good = s.personToken();
      s.setTime(s.now() + 2000);
      // A change inside the signature: the last characters can hold bits that have no effect, or can be equal by chance.
      const changed = `${good.slice(0, -20)}${good.at(-20) === "A" ? "B" : "A"}${good.slice(-19)}`;
      for (const token of ["", "x.y.z", changed, old]) {
        const results = [
          await s.client.compilePolicy(token, { team_id: "core", repository: "billing", commit: commit("t"), policy_text: "x" }),
          await s.client.decide(token, input(makeAction("fs.read", "a"))), await s.client.decidePublication(token, publication(makeAction("git.push", "main"))),
          await s.client.authorize(token, { command: "read", team_id: "core" }),
          await s.client.issueAgentToken(token, { agent_id: "a", run_id: "1", team_ids: [], roles: [], scope: [], expires_at: 1 }),
        ];
        for (const r of results) assert.deepEqual(r, { ok: false, reason: "token" });
      }
    }),
    contractCase("SEC-2 a token gives only its scope, and an agent token only the decision for an action", async (s) => {
      assert.equal(reason(await s.client.authorize(s.personToken({ scope: ["run.read"] }), { command: "approve", team_id: "core", requester: "lead" })), "scope");
      const agent = await agentToken(s);
      assert.equal(reason(await s.client.decide(agent, input(makeAction("fs.read", "a.ts")))), "ok");
      assert.equal(reason(await s.client.decidePublication(agent, publication(makeAction("pr.open", "main")))), "scope");
      assert.equal(reason(await s.client.authorize(agent, { command: "read", team_id: "core" })), "scope");
      assert.equal(reason(await s.client.decide(s.personToken(), input(makeAction("fs.read", "a.ts")))), "scope");
    }),
    contractCase("SEC-2 an agent token gives a decision only for its own run", async (s) => {
      const agent = await agentToken(s);
      assert.equal(reason(await s.client.decide(agent, input(makeAction("fs.read", "a.ts")))), "ok");
      for (const run_id of ["0043", "42", "00420", ""])
        assert.deepEqual(await s.client.decide(agent, input(makeAction("fs.read", "a.ts"), { run_id })), { ok: false, reason: "scope" }, run_id);
    }),
    contractCase("ORG-4 SEC-2 refuses an agent token with more permissions or a longer life than the person", async (s) => {
      const seconds = Math.floor(s.now() / 1000);
      const request = { agent_id: "a", run_id: "0042", team_ids: ["core"], roles: [], scope: AGENT_SCOPES, expires_at: seconds + 60 };
      for (const over of [{ team_ids: ["web"] }, { roles: ["operator" as const] }, { scope: ["run.publish"] }, { expires_at: seconds + 10_000 }])
        assert.equal(reason(await s.client.issueAgentToken(s.personToken(), { ...request, ...over })), "excess-permissions", JSON.stringify(over));
      // The person has each of these scopes, but an agent never gets one.
      for (const scope of TOKEN_SCOPES.filter((x) => x !== "gate.decide"))
        assert.equal(reason(await s.client.issueAgentToken(s.personToken(), { ...request, scope: ["gate.decide", scope] })), "excess-permissions", scope);
    }),
    contractCase("ORG-10 each command needs its role", async (s) => {
      const can = async (subject: string, command: PersonCommand, requester = "me") => reason(await s.client.authorize(s.personToken({ subject }), { command, team_id: "core", requester }));
      const table: [PersonCommand, string, string, string][] = [
        // command, then the result for: the requester of the run, the approver and operator, and a person with no role
        ["run", "ok", "role", "role"], ["run-continue", "ok", "role", "role"], ["approve", "ok", "ok", "role"], ["revise", "ok", "ok", "role"], ["refuse", "ok", "ok", "role"],
        ["decide-allow", "ok", "ok", "role"], ["decide-deny", "ok", "ok", "role"], ["answer", "ok", "ok", "role"], ["stop", "ok", "ok", "role"], ["stop-all", "role", "ok", "role"],
        ["policy-revoke", "role", "ok", "role"], ["read", "ok", "ok", "ok"],
      ];
      for (const [command, me, lead, guest] of table) assert.deepEqual([await can("me", command), await can("lead", command), await can("guest", command)], [me, lead, guest], command);
      assert.equal(await can("me", "run-continue", "lead"), "role");
      assert.equal(await can("other", "read"), "role");
    }),
    contractCase("ORG-5 ORG-6 the requester approves only with a waiver, and the result names it until its date ends", async (s) => {
      const approve = (subject: string, command: PersonCommand = "approve") => s.client.authorize(s.personToken({ subject }), { command, team_id: "core", requester: "me" });
      assert.deepEqual(value(await approve("lead")), { actor_id: "lead" });
      const waiver = { rule: "approver-differs-from-requester", owner: "lead", expires: "2027-06-30" };
      s.setTime(Date.parse("2027-06-30T23:59:58Z"));
      for (const c of ["approve", "decide-allow"] as const) assert.deepEqual(value(await approve("me", c)), { actor_id: "me", waiver });
      s.setTime(Date.parse("2027-07-01T00:00:00Z"));
      assert.equal(reason(await approve("me")), "approver-is-requester");
      assert.equal(reason(await approve("me", "decide-deny")), "ok");
      assert.equal(reason(await s.client.authorize(s.personToken({ subject: "lead" }), { command: "approve", team_id: "core" })), "invalid");
    }),
    contractCase("POL-22 gives each expected decision for a read, with no rule in a layer", async (s) => {
      const token = await agentToken(s);
      const policy = makePolicy({ layers: [] });
      for (const c of READ_EXCLUSION_CASES) {
        const d = value(await s.client.decide(token, input(makeAction("fs.read", "asked", { resolution: c.resolution }), { policy, secret_found: c.secretFound === true })));
        assert.equal(d.decision, c.expected === "default-allow" ? "allow" : "deny", c.name);
        assert.equal(d.rule_id, c.expected.startsWith("default") ? "default.fs.read" : `baseline.fs.read.${c.expected}`, c.name);
      }
    }),
    contractCase("POL-3 POL-19 deny is before ask, ask is before allow, and no rule gives the default", async (s) => {
      const token = await agentToken(s);
      const decide = async (kind: ActionKind, target: string, over: Partial<Action> = {}) => value(await s.client.decide(token, input(makeAction(kind, target, over)))).decision;
      assert.deepEqual(
        [await decide("fs.write", "src/a.ts"), await decide("fs.write", "db/1.sql"), await decide("fs.write", "secret/a"), await decide("fs.write", "SECRET/a")],
        ["allow", "ask", "deny", "deny"]);
      assert.deepEqual([await decide("fs.delete", "src/a.ts"), await decide("net.fetch", "a.com"), await decide("shell.exec", "rm /tmp/x"), await decide("git.push", "main")], ["ask", "deny", "deny", "deny"]);
      assert.notEqual(await decide("git.push", "agent/0042", { forced: true, class: "destructive" }), "allow");
    }),
    contractCase("POL-5 a write to a protected path or outside the worktree is denied, also if a rule allows it", async (s) => {
      const token = await agentToken(s);
      const paths: Action["resolution"][] = [
        { status: "resolved", location: "worktree", path: ".harness/policy.yaml" }, { status: "resolved", location: "worktree", path: ".GitHub/workflows/ci.yml" },
        { status: "resolved", location: "outside" }, { status: "unresolved", reason: "loop" },
      ];
      for (const resolution of paths) assert.equal(value(await s.client.decide(token, input(makeAction("fs.write", "x", { resolution })))).decision, "deny", JSON.stringify(resolution));
    }),
    contractCase("RUN-3 in planning, only a read is possible", async (s) => {
      const token = await agentToken(s);
      const planning = async (kind: ActionKind, target: string) => value(await s.client.decide(token, input(makeAction(kind, target), { phase: "planning" }))).decision;
      assert.deepEqual([await planning("fs.read", "src/a.ts"), await planning("fs.write", "src/a.ts"), await planning("shell.exec", "ls")], ["allow", "deny", "deny"]);
    }),
    contractCase("POL-17 a revocation is before each rule, and its decision names it", async (s) => {
      const revocations = [{ revocation_id: "rev-1", effect: { type: "deny" as const, action: "fs.write" as const, patterns: ["src/**"] } }];
      const d = value(await s.client.decide(await agentToken(s), input(makeAction("fs.write", "src/a.ts"), { revocations })));
      assert.equal(d.decision, "deny");
      assert.ok(d.rule_id.includes("rev-1"));
    }),
    contractCase("POL-17 a removed engine gives deny for each action of its runs, and not of the other runs", async (s) => {
      const token = await agentToken(s);
      const revocations = [{ revocation_id: "rev-2", effect: { type: "remove-engine" as const, engine: "own-loop" } }];
      for (const [kind, target] of [["fs.read", "src/a.ts"], ["fs.write", "src/a.ts"], ["shell.exec", "ls"]] as const) {
        assert.equal(value(await s.client.decide(token, input(makeAction(kind, target), { revocations }))).decision, "deny", kind);
        assert.equal(value(await s.client.decide(token, input(makeAction(kind, target), { revocations, engine: "other" }))).decision, "allow", kind);
      }
      for (const [engine, expected] of [["own-loop", "deny"], ["other", "allow"]] as const)
        assert.equal(value(await s.client.decidePublication(s.personToken(), publication(makeAction("git.push", "agent/0042"), { revocations, engine }))).decision, expected, engine);
    }),
    contractCase("POL-20 the class of a layer applies to the rules of each layer", async (s) => {
      const token = await agentToken(s);
      const strict = (cls: "write" | "destructive", kind: ActionKind) => makePolicy({
        layers: [{ scope: "organization", policy: { schema_version: 2, actions: { [kind]: { class: cls } } } }, { scope: "repository", policy: LAYER }],
      });
      assert.notEqual(value(await s.client.decide(token, input(makeAction("git.push", "agent/0042"), { policy: strict("destructive", "git.push") }))).decision, "allow");
      assert.equal(value(await s.client.decide(token, input(makeAction("git.push", "agent/0042"), { policy: strict("write", "git.push") }))).decision, "allow");
      assert.equal(value(await s.client.decide(token, input(makeAction("fs.read", "src/a.ts"), { policy: strict("write", "fs.read"), phase: "planning" }))).decision, "deny");
    }),
    contractCase("RUN-10 the publication gets the same rules, and only for a push and a PR", async (s) => {
      const token = s.personToken();
      const decide = async (kind: ActionKind, target: string, over = {}) => s.client.decidePublication(token, publication(makeAction(kind, target), over));
      assert.deepEqual([value(await decide("git.push", "agent/0042")).decision, value(await decide("git.push", "main")).decision, value(await decide("pr.open", "main")).decision], ["allow", "deny", "allow"]);
      assert.equal(value(await decide("git.push", "agent/0042", { revocations: [{ revocation_id: "r", effect: { type: "deny", action: "git.push", patterns: ["agent/*"] } }] })).decision, "deny");
      for (const [kind, target] of [["fs.write", "src/a.ts"], ["shell.exec", "ls"]] as const) assert.equal(reason(await decide(kind, target)), "invalid");
    }),
    contractCase("POL-15 compiles a valid policy to a snapshot, and refuses a policy that is not valid", async (s) => {
      const compile = (policy_text: string, team_id = "core") => s.client.compilePolicy(s.personToken(), { team_id, repository: "billing", commit: commit("t"), policy_text });
      const snapshot = value(await compile(JSON.stringify(LAYER)));
      assert.equal(zPolicySnapshot.safeParse(snapshot).success, true);
      assert.ok(snapshot.layers.some((l) => l.scope === "repository"));
      assert.deepEqual(value(await compile(JSON.stringify(LAYER))), snapshot);
      assert.equal(reason(await compile(JSON.stringify({ ...LAYER, actons: {} }))), "invalid");
      assert.equal(reason(await compile(JSON.stringify(LAYER), "web")), "role");
    }),
  ],
};
