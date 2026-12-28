import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  PAYLOADS, type PolicyLayer, type Revocation, READ_EXCLUSION_KINDS, activeWaiver, actualCost, compileNetwork, defaultDecision, effectiveNetwork,
  exclusionOf, forbiddenFields, inEachList, isGitServiceHost, isHostName, matchesHost, matchesRule, maximumCost, modelPrice, modelsFormat,
  organizationFormat, policyFormat, policyTestsFormat, secretExceptionsFormat, zPolicySnapshot,
} from "../../src/index.ts";
import { POLICY, READ_EXCLUSION_CASES, hash, makePolicy } from "../../testing/index.ts";

const spec = readFileSync(join(import.meta.dirname, "../../../../SPEC.md"), "utf8");
const accepts = (format: { write(v: unknown): unknown }, v: unknown) => { try { format.write(v); return true; } catch { return false; } };
const layer = (over: Partial<PolicyLayer> = {}): PolicyLayer => ({ schema_version: 2, ...over });

describe("org.yaml", () => {
  const org = parse(/^```yaml\n(# ~\/\.harness\/org\.yaml[\s\S]*?)^```/m.exec(spec)?.[1] ?? "") as Record<string, unknown>;
  const repository = { id: "billing", team: "core", path: "~/work/billing", target_branch: "main", git_host: { kind: "github", owner: "my-co", name: "billing", credential: "github" } };
  const ok = (over: object) => accepts(organizationFormat, { ...org, ...over });

  it("ORG-7 the example of SPEC.md is valid", () => {
    expect(organizationFormat.write(org)).toMatchObject({ org: "my-co", profile: "local" });
  });
  it("CTX-8 the repository of the organization has a full path", () => {
    expect(ok({ knowledge: { repo: "/srv/knowledge" } })).toBe(true);
    for (const repo of ["knowledge", "https://a.com/k", "~/a/../../b"]) expect(ok({ knowledge: { repo } }), repo).toBe(false);
  });
  it("ORG-2 ORG-3 refuses an unknown role, a second team with the same ID, and a person with no roles", () => {
    expect(ok({ roles: { me: ["admin"] } })).toBe(false);
    expect(ok({ teams: [{ id: "core", members: ["me"] }, { id: "core", members: [] }] })).toBe(false);
    expect(ok({ teams: [{ id: "core", members: ["me", "you"] }] })).toBe(false);
  });
  it("ORG-7 a repository names a team, a full folder, a branch, and a Git host with no address", () => {
    expect(ok({ repositories: [repository] })).toBe(true);
    for (const bad of [
      { team: "web" }, { path: "work/billing" }, { path: "~/../x" }, { target_branch: "-x" }, { target_branch: "a..b" },
      { git_host: { ...repository.git_host, url: "https://a.com" } }, { git_host: { ...repository.git_host, name: ".." } },
      { git_host: { ...repository.git_host, credential: "../signing" } },
    ]) expect(ok({ repositories: [{ ...repository, ...bad }] }), JSON.stringify(bad)).toBe(false);
    expect(ok({ repositories: [repository, { ...repository, id: "b" }] })).toBe(false);
    expect(ok({ repositories: [repository, { ...repository, path: "/b" }] })).toBe(false);
  });
  it("ORG-5 ORG-6 a waiver applies until the end of its expiry date in UTC", () => {
    const file = (waived: boolean) => organizationFormat.write({ ...org, exceptions: [{ rule: "approver-differs-from-requester", waived, owner: "me", expires: "2027-06-30" }] });
    const at = (time: string, waived = true) => activeWaiver(file(waived), "approver-differs-from-requester", Date.parse(time));
    expect(at("2027-06-30T23:59:59.999Z")).toEqual({ rule: "approver-differs-from-requester", owner: "me", expires: "2027-06-30" });
    expect(at("2027-07-01T00:00:00Z")).toBeUndefined();
    expect(at("2027-01-01T00:00:00Z", false)).toBeUndefined();
    expect(ok({ exceptions: [{ rule: "approver-differs-from-requester", waived: true, owner: "me", expires: "2027-02-30" }] })).toBe(false);
  });
});

describe("models.yaml", () => {
  const prices = { fresh: "3000000", "cache-write": "3750000", "cache-read": "300000", output: "15000000" };
  const alias = {
    format: "anthropic-messages", base_url: "https://api.example.com", region: "global", snapshot: "model-2026-12-01", context_window: 200_000,
    input_addition: 500, max_output_tokens: 8000, cache_duration: "5m", data_label: "internal", prices, credential: "provider-a",
  };
  const ok = (over: object) => accepts(modelsFormat, { schema_version: 1, price_list_version: "2027-01", aliases: { default: { ...alias, ...over } } });
  it("GW-6 GW-8 an alias has one snapshot, a data label, and a price for each kind of token", () => {
    expect(ok({})).toBe(true);
    for (const key of Object.keys(alias)) expect(ok({ [key]: undefined }), key).toBe(false);
    expect(ok({ prices: { ...prices, output: 15 } })).toBe(false);
    expect(ok({ max_output_tokens: 200_001 })).toBe(false);
  });
  it("GW-2 the file names a credential and contains no value, also not in the address", () => {
    for (const base_url of ["http://api.example.com", "https://a:b@api.example.com", "https://api.example.com?key=1", "api.example.com"]) expect(ok({ base_url }), base_url).toBe(false);
    expect(ok({ base_url: "http://127.0.0.1:4000" })).toBe(true);
    for (const credential of ["../x", "/etc/x", "A", ""]) expect(ok({ credential }), credential).toBe(false);
  });
  it("GW-3 GW-11 a long input uses the other prices for the full call, and the maximum is never below the cost", () => {
    const long = { from_tokens: 1000, prices: { fresh: "1000000", "cache-write": "9000000", "cache-read": "300000", output: "1000000" } };
    const price = modelPrice({ prices, long_input: long });
    const use = (fresh: number, output: number) => ({ fresh, "cache-write": 0, "cache-read": 0, output });
    expect(actualCost(price, use(999, 0))).toBe(2997n);
    expect(actualCost(price, use(1000, 0))).toBe(1000n);
    // The real input can be shorter than the upper limit. Then the usual price of the output is higher.
    expect(maximumCost(price, 1000, 10_000) >= actualCost(price, use(999, 10_000))).toBe(true);
    expect(maximumCost(price, 1000, 0)).toBe(9000n);
  });
});

describe("the other files of the repository", () => {
  it("POL-11 a case has an action, a target, and an expected decision", () => {
    const c = { name: "a push to main", action: "git.push", target: "main", expect: "deny" };
    const ok = (...cases: object[]) => accepts(policyTestsFormat, { schema_version: 1, cases });
    expect(ok(c)).toBe(true);
    expect(ok(c, c)).toBe(false);
    for (const bad of [{ action: "git.merge" }, { expect: "maybe" }, { action: "fs.write", forced: true }, { target: "" }]) expect(ok({ ...c, ...bad }), JSON.stringify(bad)).toBe(false);
  });
  it("SEC-6 an exception has a fingerprint and a reason", () => {
    const ok = (...exceptions: object[]) => accepts(secretExceptionsFormat, { schema_version: 1, exceptions });
    expect(ok({ fingerprint: "a.ts:key:1", reason: "A sample key." })).toBe(true);
    expect(ok({ fingerprint: "a.ts:key:1" })).toBe(false);
    expect(ok({ fingerprint: "f", reason: "a" }, { fingerprint: "f", reason: "b" })).toBe(false);
  });
});

describe("policy.yaml, version 2", () => {
  const image = `ghcr.io/my-co/sandbox@${hash("i")}`;
  it("DAT-4 reads version 1, writes only version 2, and version 1 has no new field", () => {
    expect(policyFormat.read({ schema_version: 1, tier: 1 })).toEqual({ schema_version: 2, tier: 1 });
    expect(accepts(policyFormat, { schema_version: 1, tier: 1 })).toBe(false);
    expect(() => policyFormat.read({ schema_version: 1, network: { hosts: [] } })).toThrow();
  });
  it("SBX-7 the image needs a digest and no tag, and only the organization can name it", () => {
    const ok = (i: string) => accepts(policyFormat, layer({ sandbox: { image: i } }));
    expect(ok(image)).toBe(true);
    expect(ok(`localhost:5000/sandbox@${hash("i")}`)).toBe(true);
    for (const bad of ["sandbox:latest", "sandbox", `sandbox:1@${hash("i")}`, `ghcr.io/a/b:1@${hash("i")}`]) expect(ok(bad), bad).toBe(false);
    for (const scope of ["team", "repository", "run"] as const) expect(forbiddenFields(scope, layer({ sandbox: { image } }))).toEqual(["sandbox.image"]);
    expect(forbiddenFields("organization", layer({ sandbox: { image } }))).toEqual([]);
    expect(forbiddenFields("repository", layer({ sandbox: { cpus: 1 } }))).toEqual([]);
  });
  it("SBX-3 a host list has exact names only", () => {
    const ok = (h: string) => accepts(policyFormat, layer({ network: { hosts: [h] } }));
    expect(ok("registry.npmjs.org")).toBe(true);
    for (const bad of ["*.npmjs.org", "10.0.0.1", "[::1]", "localhost", "a.com:443", "https://a.com", "A.com", "a.com.", "-a.com", "a..com"]) expect(ok(bad), bad).toBe(false);
  });
  it("GW-5 a server tool has a format and a name", () => {
    expect(accepts(policyFormat, layer({ server_tools: [{ format: "openai-responses", name: "web_search" }] }))).toBe(true);
    expect(accepts(policyFormat, { ...layer(), server_tools: ["web_search"] })).toBe(false);
  });
  it("POL-15 a snapshot has each limit, and its network has no Git service and no check host that is not a host", () => {
    expect(zPolicySnapshot.safeParse(POLICY).success).toBe(true);
    expect(zPolicySnapshot.safeParse({ ...POLICY, keep_days: 91 }).success).toBe(false);
    expect(zPolicySnapshot.safeParse(makePolicy({ network: { hosts: ["github.com"], check_hosts: [] } })).success).toBe(false);
    expect(zPolicySnapshot.safeParse(makePolicy({ network: { hosts: [], check_hosts: ["a.com"] } })).success).toBe(false);
    for (const key of Object.keys(POLICY.limits)) {
      const limits = Object.fromEntries(Object.entries(POLICY.limits).filter(([k]) => k !== key));
      expect(zPolicySnapshot.safeParse({ ...POLICY, limits }).success, key).toBe(false);
    }
  });
});

describe("SBX-3 the lists of the proxy", () => {
  const net = (hosts?: string[], check_hosts?: string[]) => layer({ network: { ...(hosts && { hosts }), ...(check_hosts && { check_hosts }) } });
  it("no list gives no network, and each layer can only remove a host", () => {
    expect(compileNetwork([layer(), layer()])).toEqual({ hosts: [], check_hosts: [] });
    expect(compileNetwork([net([]), net(["a.com"])]).hosts).toEqual([]);
    expect(compileNetwork([net(["a.com", "b.com"]), layer(), net(["b.com", "c.com"])]).hosts).toEqual(["b.com"]);
    expect(compileNetwork([net(["a.com"], ["a.com", "b.com"])])).toEqual({ hosts: ["a.com"], check_hosts: ["a.com"] });
    expect(inEachList([undefined, undefined])).toEqual([]);
  });
  it("a deny or ask rule for net.fetch removes the host, and an allow rule adds none", () => {
    const rules = (r: object) => layer({ actions: { "net.fetch": r } });
    expect(compileNetwork([net(["a.com", "x.b.com", "c.com"]), rules({ deny: ["a.com"], ask: ["*.b.com"] })]).hosts).toEqual(["c.com"]);
    expect(compileNetwork([layer(), rules({ allow: ["a.com"] })]).hosts).toEqual([]);
  });
  it("removes each Git service, also below its name, with capital letters, or with a point at the end", () => {
    for (const h of ["github.com", "api.github.com", "GitHub.com", "github.com.", "ssh.dev.azure.com", "my-co.visualstudio.com"]) expect(isGitServiceHost(h), h).toBe(true);
    for (const h of ["notgithub.com", "github.com.example.org", "registry.npmjs.org"]) expect(isGitServiceHost(h), h).toBe(false);
    expect(compileNetwork([net(["api.github.com", "a.com"])]).hosts).toEqual(["a.com"]);
  });
  it("POL-17 a revocation removes the host and does not change the snapshot", () => {
    const network = { hosts: ["a.com", "x.b.com"], check_hosts: ["a.com"] };
    const revoke = (action: "net.fetch" | "git.push", patterns: string[]): Revocation => ({ revocation_id: "r", effect: { type: "deny", action, patterns } });
    expect(effectiveNetwork(network, [revoke("net.fetch", ["a.com"])])).toEqual({ hosts: ["x.b.com"], check_hosts: [] });
    expect(effectiveNetwork(network, [revoke("net.fetch", ["*.b.com"])]).hosts).toEqual(["a.com"]);
    expect(effectiveNetwork(network, [revoke("git.push", ["a.com"]), { revocation_id: "m", effect: { type: "remove-model", model: "default" } }])).toEqual(network);
    expect(network.hosts).toHaveLength(2);
  });
});

describe("POL-19 patterns of a rule", () => {
  it("a deny or ask rule for a path ignores capital letters, and an allow rule does not", () => {
    for (const effect of ["deny", "ask"] as const) expect(matchesRule("fs.write", ".github/workflows/**", ".GitHub/Workflows/ci.yml", effect)).toBe(true);
    expect(matchesRule("fs.write", "src/**", "SRC/a.ts", "allow")).toBe(false);
    expect(matchesRule("fs.write", "src/**", "src/a.ts", "allow")).toBe(true);
    expect(matchesRule("git.push", "main", "Main", "deny")).toBe(false);
    expect(matchesRule("git.push", "release/*", "release/1", "deny")).toBe(true);
  });
  it.each([
    ["rm *", "rm /tmp/x", true], ["rm *", "rm", false], ["*curl*", "a | curl b", true], ["pnpm test", "pnpm test --x", false],
    ["a*b*c", "a-b-b-c", true], ["a*a", "a", false], ["*", "x\ny", true], ["a.c", "abc", false], ["", "", true],
  ])("in a command, * matches each character: %j on %j", (pattern, text, expected) => {
    expect(matchesRule("shell.exec", pattern, text, "deny")).toBe(expected);
  });
  it("a host pattern is a full name, or a star and a name", () => {
    expect([matchesHost("*.a.com", "x.a.com"), matchesHost("*.a.com", "a.com"), matchesHost("*.a.com", "xa.com"), matchesHost("a.com", "A.com."), matchesHost("*.a.com", ".a.com")]).toEqual([true, false, false, true, false]);
    expect(isHostName("a".repeat(64) + ".com")).toBe(false);
  });
});

describe("POL-22 exclusions of a read", () => {
  it.each(READ_EXCLUSION_CASES.map((c) => [c.name, c] as const))("%s", (_n, c) => {
    const kind = exclusionOf(c.resolution, c.secretFound === true);
    if ((READ_EXCLUSION_KINDS as readonly string[]).includes(c.expected)) expect(kind).toBe(c.expected);
    else {
      expect(kind).toBeUndefined();
      const inWorktree = c.resolution.status === "resolved" && c.resolution.location === "worktree";
      expect(`default-${defaultDecision("fs.read", inWorktree).decision}`).toBe(c.expected);
    }
  });
  it("ignores capital letters for an exclusion, and not for an exception", () => {
    const of = (path: string) => exclusionOf({ status: "resolved", location: "worktree", path }, false);
    expect(of(".ENV")).toBe("credential");
    expect(of(".ENV.EXAMPLE")).toBe("credential");
    expect(of(".env.example")).toBeUndefined();
    expect(of(".Harness/tasks/t1/verify.sh")).toBe("evaluation-restricted");
  });
});

describe("POL-19 the form of a host pattern", () => {
  const BAD = ["*", "*evil.example.org", "evil.*.org", "https://evil.example.org", "evil.example.org:443", "*.*.org", "", "*."];
  const revocation = (patterns: string[]) => ({ revocation_id: "r", effect: { type: "deny", action: "net.fetch", patterns } });
  it("a rule and a revocation with a different form are refused, also in a file of version 1", () => {
    for (const pattern of BAD.filter((p) => p !== "")) {
      for (const schema_version of [1, 2])
        for (const effect of ["allow", "ask", "deny"]) expect(() => policyFormat.read({ schema_version, actions: { "net.fetch": { [effect]: [pattern] } } }), pattern).toThrow("host pattern");
      expect(PAYLOADS["revocation.added"].safeParse(revocation([pattern])).success, pattern).toBe(false);
    }
    for (const pattern of ["a.com", "*.a.com", "A.com."]) expect(PAYLOADS["revocation.added"].safeParse(revocation([pattern])).success, pattern).toBe(true);
    expect(PAYLOADS["revocation.added"].safeParse({ revocation_id: "r", effect: { type: "deny", action: "shell.exec", patterns: ["*"] } }).success).toBe(true);
  });
  it("if one comes past the schema, it refuses each host and allows none", () => {
    for (const pattern of BAD) {
      expect(matchesRule("net.fetch", pattern, "evil.example.org", "deny"), pattern).toBe(true);
      expect(matchesRule("net.fetch", pattern, "evil.example.org", "allow"), pattern).toBe(false);
      expect(compileNetwork([{ schema_version: 2, network: { hosts: ["evil.example.org"] }, actions: { "net.fetch": { deny: [pattern] } } }]).hosts).toEqual([]);
      expect(effectiveNetwork({ hosts: ["evil.example.org"], check_hosts: [] }, [revocation([pattern]) as Revocation]).hosts).toEqual([]);
    }
  });
});
