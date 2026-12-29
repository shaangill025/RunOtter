import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createPrivateKey } from "node:crypto";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { type Action, type ApiResult, COMMAND_RULES, type DecisionInput, type Organization, PERSON_COMMANDS, type PersonCommand, TOKEN_SCOPES, type TokenScope, organizationFormat } from "@harness/contracts";
import { type ControlPlaneSubject, READ_EXCLUSION_CASES, START, SUITE_ORGANIZATION, commit, controlPlaneSuite, makeAction, makePolicy, runSuite } from "@harness/contracts/testing";
import { SigningKey, openControlPlane } from "../src/index.ts";
import { signToken } from "../src/identity/issuer.ts";
import { FULL, knownKey, layer, makeHome } from "./samples.ts";

interface Subject extends ControlPlaneSubject { readonly home: string }
function subject(home = makeHome()): Subject {
  let time = START;
  const { client, personToken } = openControlPlane(home, () => time);
  return {
    home, client, now: () => time, setTime: (ms) => { time = ms; },
    personToken: (over = {}) => personToken({ subject: over.subject ?? "me", scope: over.scope ?? TOKEN_SCOPES, ...(over.seconds === undefined ? {} : { seconds: over.seconds }) }),
  };
}
const setOrg = (home: string, over: Partial<Organization>) => { writeFileSync(join(home, "org.yaml"), stringify({ ...SUITE_ORGANIZATION, ...over })); };
const reason = (r: ApiResult<unknown>) => (r.ok ? "ok" : r.reason);
function value<T>(r: ApiResult<T>): T {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.value;
}
async function agent(s: Subject, over = {}): Promise<string> {
  return value(await s.client.issueAgentToken(s.personToken(), { agent_id: "agent-me-own-loop", run_id: "0042", team_ids: ["core"], roles: [], scope: ["gate.decide"], expires_at: Math.floor(s.now() / 1000) + 60, ...over })).token;
}
const POLICY = makePolicy({ layers: [layer("repository", { actions: { "fs.write": { allow: ["**"] }, "git.push": { allow: ["**"], deny: ["main"] }, "pr.open": { ask: ["main"] } } })] });
const input = (action: Action, over: Partial<DecisionInput> = {}): DecisionInput => ({ run_id: "0042", action, policy: POLICY, phase: "running", engine: "own-loop", secret_found: false, revocations: [], ...over });
const publication = (action: Action, over = {}) => ({ run_id: "0042", action, candidate_sha: commit("c"), engine: "own-loop", policy: POLICY, revocations: [], ...over });
const compileInput = (policy_text: string, over = {}) => ({ team_id: "core", repository: "billing", commit: commit("t"), policy_text, ...over });

describe("the API of the control plane", () => {
  it("SEC-1 SEC-2 ORG-4 ORG-5 ORG-6 ORG-10 POL-15 passes the contract suite with real files", async () => {
    const results = await runSuite(controlPlaneSuite, () => subject());
    expect(results.length).toBe(controlPlaneSuite.cases.length);
    expect(results.filter((r) => !r.passed)).toEqual([]);
    expect(READ_EXCLUSION_CASES.length).toBeGreaterThan(10);
  });

  it("SEC-1 each operation refuses a token with each other scope, and an agent token gives only a decision", async () => {
    const s = subject(), a = await agent(s);
    const operations: [string, TokenScope, (t: string) => Promise<ApiResult<unknown>>][] = [
      ["compile", "run.start", (t) => s.client.compilePolicy(t, compileInput("schema_version: 2"))],
      ["issue", "run.start", (t) => s.client.issueAgentToken(t, { agent_id: "a", run_id: "1", team_ids: ["core"], roles: [], scope: [], expires_at: 1 })],
      ["publication", "run.publish", (t) => s.client.decidePublication(t, publication(makeAction("git.push", "agent/1")))],
      ...PERSON_COMMANDS.map((command): [string, TokenScope, (t: string) => Promise<ApiResult<unknown>>] => [command, COMMAND_RULES[command].scope, (t) => s.client.authorize(t, { command, team_id: "core", requester: "me" })]),
    ];
    for (const [name, scope, call] of operations) {
      expect(await call(s.personToken({ scope: TOKEN_SCOPES.filter((x) => x !== scope) })), name).toEqual({ ok: false, reason: "scope" });
      expect(await call(a), name).toEqual({ ok: false, reason: "scope" });
      expect(reason(await call(s.personToken({ scope: [scope] }))), name).not.toMatch(/^(?:scope|token)$/);
    }
    expect(await s.client.decide(s.personToken(), input(makeAction("fs.read", "a")))).toEqual({ ok: false, reason: "scope" });
  });

  it("SEC-1 a token of a different organization or of a different key is refused with no more information", async () => {
    const s = subject();
    const org = subject(makeHome({ ...SUITE_ORGANIZATION, org: "other-co" })), key = subject(makeHome(SUITE_ORGANIZATION, FULL, 8));
    for (const other of [org, key]) {
      expect(await s.client.authorize(other.personToken(), { command: "read", team_id: "core" })).toEqual({ ok: false, reason: "token" });
      expect(await s.client.decide(await agent(other), input(makeAction("fs.read", "a")))).toEqual({ ok: false, reason: "token" });
    }
    expect(await s.client.authorize("", { command: "constructor" as PersonCommand, team_id: "core" })).toEqual({ ok: false, reason: "token" });
  });

  it("ORG-10 ORG-4 a role or a team that org.yaml does not give any more has no effect, also with an old token", async () => {
    const s = subject(), old = s.personToken(), a = await agent(s);
    expect(reason(await s.client.authorize(old, { command: "revise", team_id: "core" }))).toBe("ok");
    setOrg(s.home, { roles: { ...SUITE_ORGANIZATION.roles, me: [] } });
    expect(reason(await s.client.authorize(old, { command: "revise", team_id: "core" }))).toBe("role");
    for (const r of [s.client.compilePolicy(old, compileInput("schema_version: 2")), s.client.decidePublication(old, publication(makeAction("git.push", "agent/1"))), s.client.decide(a, input(makeAction("fs.read", "a")))])
      expect(reason(await r)).toBe("role");
    setOrg(s.home, { teams: [{ id: "core", members: ["lead"] }, { id: "web", members: ["me"] }] });
    expect(reason(await s.client.decide(a, input(makeAction("fs.read", "a"))))).toBe("role");
    expect(reason(await s.client.authorize(old, { command: "read", team_id: "core" }))).toBe("role");
    expect(reason(await s.client.authorize(old, { command: "read", team_id: "web" }))).toBe("role");
  });

  it("SEC-1 ORG-4 an agent token with a correct signature gives no decision without a team or without the scope", async () => {
    const s = subject();
    const claims = { kind: "agent", subject: "a", org_id: "my-co", team_ids: ["core"], roles: [], scope: ["gate.decide"], expires_at: Math.floor(s.now() / 1000) + 60, run_id: "0042", started_by: "me" };
    const decide = async (over: object) => reason(await s.client.decide(signToken(new SigningKey(createPrivateKey(knownKey())), { ...claims, ...over }), input(makeAction("fs.read", "a"))));
    expect([await decide({}), await decide({ team_ids: [] }), await decide({ scope: [] })]).toEqual(["ok", "role", "scope"]);
    expect(await s.client.issueAgentToken(s.personToken(), { agent_id: "a", run_id: "1", team_ids: [], roles: [], scope: ["gate.decide"], expires_at: claims.expires_at })).toEqual({ ok: false, reason: "invalid", detail: "an agent token needs a team" });
  });

  it("SEC-2 a token of a different run gives no decision, before each other examination", async () => {
    const s = subject(), a = await agent(s), read = makeAction("fs.read", "a");
    for (const run_id of ["0043", "", undefined, null, ["0042"]] as string[])
      expect(await s.client.decide(a, input(read, { run_id })), JSON.stringify(run_id)).toEqual({ ok: false, reason: "scope" });
    expect(await s.client.decide(await agent(s, { run_id: "0043" }), input(read))).toEqual({ ok: false, reason: "scope" });
    setOrg(s.home, { roles: { ...SUITE_ORGANIZATION.roles, me: [] } });
    expect(reason(await s.client.decide(a, input(read, { run_id: "0043" })))).toBe("scope");
  });

  it("ORG-5 a requester that is not a person never gives an approval", async () => {
    const s = subject();
    for (const requester of ["", " ", "a b", null, 0, {}, []])
      for (const who of ["me", "lead"])
        expect(await s.client.authorize(s.personToken({ subject: who }), { command: "approve", team_id: "core", requester: requester as string }), JSON.stringify(requester)).toEqual({ ok: false, reason: "invalid", detail: "the requester of the run is not correct" });
  });

  it("ORG-10 a person with all roles gets deny for a push to main and for a protected path", async () => {
    const all = { ...SUITE_ORGANIZATION, roles: { ...SUITE_ORGANIZATION.roles, me: ["requester", "approver", "policy-owner", "operator", "budget-owner"] as const } };
    const s = subject(makeHome(organizationFormat.write(all)));
    expect(value(await s.client.decidePublication(s.personToken(), publication(makeAction("git.push", "main"))))).toEqual({ decision: "deny", rule_id: "repository.git.push.deny.main" });
    expect(value(await s.client.decide(await agent(s), input(makeAction("fs.write", ".harness/policy.yaml")))).decision).toBe("deny");
    expect(reason(await s.client.issueAgentToken(s.personToken(), { agent_id: "a", run_id: "1", team_ids: ["core"], roles: ["approver"], scope: ["gate.decide"], expires_at: Math.floor(s.now() / 1000) + 9 }))).toBe("excess-permissions");
  });

  it("ORG-5 ORG-6 the waiver ends with its date while the plan waits, and a renewed one applies at once", async () => {
    const s = subject();
    const approve = (who: string) => s.client.authorize(s.personToken({ subject: who }), { command: "approve", team_id: "core", requester: "me" });
    s.setTime(Date.parse("2027-06-30T23:59:59.999Z"));
    expect(value(await approve("me")).waiver?.expires).toBe("2027-06-30");
    s.setTime(Date.parse("2027-07-01T00:00:00.000Z"));
    expect(await approve("me")).toEqual({ ok: false, reason: "approver-is-requester", detail: "the waiver of lead for the rule approver-differs-from-requester ended after 2027-06-30 (UTC)" });
    expect(value(await approve("lead"))).toEqual({ actor_id: "lead" });
    const rule = "approver-differs-from-requester";
    setOrg(s.home, { exceptions: [{ rule, waived: true, owner: "lead", expires: "2027-07-01" }] });
    expect(value(await approve("me")).waiver?.expires).toBe("2027-07-01");
    setOrg(s.home, { exceptions: [{ rule, waived: false, owner: "lead", expires: "2027-07-01" }] });
    expect(reason(await approve("me"))).toBe("approver-is-requester");
  });

  it.each([
    ["an owner that does not exist", { owner: "nobody" }], ["an unknown rule", { rule: "no-review" }], ["no date", { expires: undefined }], ["a date that does not exist", { expires: "2027-02-30" }], ["no owner", { owner: undefined }],
  ])("ORG-6 a waiver with %s makes org.yaml not valid, and no request is permitted", async (_, over) => {
    const s = subject(), token = s.personToken();
    const e = { rule: "approver-differs-from-requester", waived: true, owner: "lead", expires: "2027-06-30", ...over };
    writeFileSync(join(s.home, "org.yaml"), stringify({ ...SUITE_ORGANIZATION, exceptions: [e] }));
    await expect(s.client.authorize(token, { command: "approve", team_id: "core", requester: "me" })).rejects.toThrow("org.yaml is not correct");
  });

  it("ORG-2 an organization with two persons and no waiver uses the same code", async () => {
    const s = subject(makeHome(organizationFormat.write({ schema_version: 1, org: "two", profile: "local", teams: [{ id: "core", members: ["me", "b"] }], roles: { me: ["requester", "approver"], b: ["approver"] } })));
    const approve = (who: string) => s.client.authorize(s.personToken({ subject: who }), { command: "approve", team_id: "core", requester: "me" });
    expect(reason(await approve("me"))).toBe("approver-is-requester");
    expect(value(await approve("b"))).toEqual({ actor_id: "b" });
  });

  it("ORG-9 the local issuer does not serve the profile company", () => {
    const home = makeHome({ ...SUITE_ORGANIZATION, profile: "company" });
    expect(() => subject(home).personToken()).toThrow("comes in M5");
  });

  it("POL-15 a changed file of the organization has no effect on a snapshot, and applies to the next compilation", async () => {
    const s = subject(), a = await agent(s), text = "schema_version: 2\nactions: { fs.write: { allow: ['**'] } }";
    const compile = async () => value(await s.client.compilePolicy(s.personToken(), compileInput(text)));
    const before = await compile();
    const file = join(s.home, "policy/organization.yaml");
    writeFileSync(file, stringify({ ...FULL, actions: { "fs.write": { deny: ["**"] } } }));
    const decide = async (policy: typeof before) => value(await s.client.decide(a, input(makeAction("fs.write", "a"), { policy }))).decision;
    expect(await decide(before)).toBe("allow");
    const after = await compile();
    expect(after.hash).not.toBe(before.hash);
    expect(await decide(after)).toBe("deny");
    rmSync(file);
    expect(await decide(before)).toBe("allow");
    await expect(compile()).rejects.toThrow("is absent");
  });

  it("POL-4 a policy in the worktree has no effect: only the given text of the target commit applies", async () => {
    const home = makeHome(), repository = join(dirname(home), "billing");
    mkdirSync(join(repository, ".harness"), { recursive: true });
    writeFileSync(join(repository, ".harness/policy.yaml"), "schema_version: 2\ntier: 1\nactions: { shell.exec: { allow: ['*'] } }");
    setOrg(home, { repositories: [{ id: "billing", team: "core", path: repository, target_branch: "main", git_host: { kind: "github", owner: "my-co", name: "billing", credential: "github" } }] });
    const s = subject(home), before = process.cwd();
    try {
      process.chdir(repository);
      const p = value(await s.client.compilePolicy(s.personToken(), compileInput("schema_version: 2\ntier: 0")));
      expect([p.tier, p.layers.length]).toEqual([0, 2]);
      expect(value(await s.client.decide(await agent(s), input(makeAction("shell.exec", "ls"), { policy: p }))).decision).toBe("deny");
    } finally {
      process.chdir(before);
    }
  });

  it("POL-15 the policy of the team applies, and a policy file with an incorrect name is an error", async () => {
    const s = subject(), teams = join(s.home, "policy/teams");
    const compile = (over = {}) => s.client.compilePolicy(s.personToken({ subject: "other" }), compileInput("schema_version: 2", { team_id: "web", ...over }));
    writeFileSync(join(teams, "web.yaml"), "schema_version: 2\nbudgets: { steps: 7 }");
    expect(value(await compile()).limits.steps).toBe(7);
    for (const name of ["Web.yml", "wbe.yaml", "web.yml"]) {
      writeFileSync(join(teams, name), "schema_version: 2");
      await expect(compile(), name).rejects.toThrow("does not have the name of a team");
      rmSync(join(teams, name));
    }
    writeFileSync(join(teams, "web.yaml"), "schema_version: 2\nsandbox: { image: 'x@sha256:' }");
    await expect(compile()).rejects.toThrow("web.yaml is not correct");
  });

  it("POL-15 two teams that can have the same policy file are an error", async () => {
    const s = subject();
    setOrg(s.home, { teams: [{ id: "core", members: ["me"] }, { id: "Core", members: ["lead"] }] });
    await expect(s.client.compilePolicy(s.personToken(), compileInput("schema_version: 2"))).rejects.toThrow("can have the same policy file: Core.yaml");
  });

  it("POL-15 ORG-7 the policy folder must exist, and other users must not be able to change it", async () => {
    const s = subject(), folder = join(s.home, "policy"), compile = () => s.client.compilePolicy(s.personToken(), compileInput("schema_version: 2"));
    chmodSync(folder, 0o777);
    await expect(compile()).rejects.toThrow(/other users can change .*policy\./);
    chmodSync(folder, 0o700);
    expect(reason(await compile())).toBe("ok");
    renameSync(folder, join(s.home, "moved"));
    await expect(compile()).rejects.toThrow(/policy is absent/);
  });

  it("POL-3 POL-7 an incorrect input for the compilation is refused with a reason", async () => {
    const s = subject();
    setOrg(s.home, { repositories: [{ id: "shop", team: "web", path: "/x", target_branch: "main", git_host: { kind: "github", owner: "my-co", name: "shop", credential: "github" } }] });
    const compile = (over: object, text = "schema_version: 2") => s.client.compilePolicy(s.personToken(), compileInput(text, over));
    expect(await compile({ repository: "shop" })).toMatchObject({ reason: "invalid", detail: expect.stringContaining("not a repository of the team") as string });
    expect(reason(await compile({ commit: "main" }))).toBe("invalid");
    expect(await compile({}, "schema_version: 2\nsandbox: { image: 'x@sha256:" + "0".repeat(64) + "' }")).toMatchObject({ reason: "invalid", detail: expect.stringContaining("only the organization") as string });
    const { limits: _, ...less } = FULL;
    writeFileSync(join(s.home, "policy/organization.yaml"), stringify(less));
    expect(await compile({})).toMatchObject({ reason: "invalid", detail: expect.stringContaining("limits.usd_per_person_per_day") as string });
  });

  it("POL-1 POL-6 an input that is not valid gives no decision", async () => {
    const s = subject(), a = await agent(s), read = makeAction("fs.read", "a");
    const push = makeAction("git.push", "agent/1");
    const bad: object[] = [
      { action: { ...read, class: "write", resolution: undefined } }, { action: { ...push, forced: true } }, { action: { ...makeAction("fs.delete", "a"), class: "read" } }, { action: undefined }, { phase: "checking" }, { phase: undefined },
      { secret_found: undefined }, { secret_found: "false" }, { engine: "" }, { revocations: undefined }, { revocations: [{ revocation_id: "r", effect: { type: "allow" } }] },
      { policy: { ...POLICY, tier: 0 } }, { policy: { ...POLICY, layers: [] } }, { policy: undefined },
    ];
    for (const over of bad) expect(reason(await s.client.decide(a, { ...input(read), ...over })), JSON.stringify(over)).toBe("invalid");
    for (const over of [{ run_id: "" }, { candidate_sha: "abc" } as object, { action: makeAction("git.commit", "x") }, { action: undefined }])
      expect(reason(await s.client.decidePublication(s.personToken(), { ...publication(push), ...over }))).toBe("invalid");
    expect(value(await s.client.decidePublication(s.personToken(), publication(makeAction("pr.open", "main")))).decision).toBe("ask");
  });

  it("SEC-2 an agent token has a life in the future, never longer than the one of the person", async () => {
    const s = subject(), now = Math.floor(s.now() / 1000);
    const issue = (over: object) => s.client.issueAgentToken(s.personToken(), { agent_id: "a", run_id: "1", team_ids: ["core"], roles: [], scope: ["gate.decide"], expires_at: now + 60, ...over });
    expect([reason(await issue({ expires_at: now })), reason(await issue({ expires_at: now + 301 })), reason(await issue({ expires_at: now + 300 }))]).toEqual(["invalid", "excess-permissions", "ok"]);
    expect([reason(await issue({ run_id: "../x" })), reason(await issue({ scope: undefined })), reason(await issue({ agent_id: "" }))]).toEqual(["invalid", "invalid", "invalid"]);
    const a = await agent(s);
    s.setTime(s.now() + 60_000);
    expect(await s.client.decide(a, input(makeAction("fs.read", "a")))).toEqual({ ok: false, reason: "token" });
  });
});
