import { describe, expect, it } from "vitest";
import { type PolicyLayer, zPolicySnapshot } from "@harness/contracts";
import { hash } from "@harness/contracts/testing";
import { ConfigurationError, compile, readLayer } from "../src/index.ts";
import { FULL, layer } from "./samples.ts";

const org = layer("organization", FULL);

describe("compile", () => {
  it("POL-3 POL-15 each value is the strictest of the layers, and the snapshot is valid", () => {
    const repository = layer("repository", {
      tier: 0, assurance: { minimum: "A3" }, engines: ["other", "third"], models: ["small"],
      budgets: { steps: 70, usd: "4.999999", minutes: 10, tool_seconds: 500, repair_cycles: 0 }, waits: { decision_minutes: 5 },
      limits: { usd_per_person_per_day: 100 }, evidence: { keep_days: 1 }, sandbox: { cpus: 1, memory_mb: 99_999 },
      network: { hosts: ["a.example.com", "c.example.com"], check_hosts: ["a.example.com", "b.example.com"] }, server_tools: [{ format: "anthropic-messages", name: "code" }],
    });
    const p = compile([repository, org]);
    expect(zPolicySnapshot.safeParse(p).success).toBe(true);
    expect(p).toMatchObject({
      tier: 0, minimum_assurance: "A3", engines: ["other"], models: ["small"], keep_days: 90, waits: { decision_minutes: 5, question_minutes: 60 },
      limits: { steps: 60, cost_microusd: "4999999", active_minutes: 10, tool_seconds: 120, repair_cycles: 0, plan_revisions: 2, questions: 3, child_depth: 3, person_day_microusd: "20000000", open_agent_prs: 5 },
      sandbox: { cpus: 1, memory_mb: 2048, processes: 128, disk_mb: 4096 }, network: { hosts: ["a.example.com"], check_hosts: ["a.example.com"] },
      server_tools: [{ format: "anthropic-messages", name: "code" }],
    });
    expect(p.layers.map((l) => l.scope)).toEqual(["organization", "repository"]);
    expect(compile([org, repository])).toEqual(p);
  });

  it("POL-3 with no list for engines, models, hosts, or server tools, none is permitted", () => {
    const { engines: _e, models: _m, network: _n, server_tools: _s, ...rest } = FULL;
    expect(compile([layer("organization", rest)])).toMatchObject({ engines: [], models: [], network: { hosts: [], check_hosts: [] }, server_tools: [] });
  });

  it("POL-3 a money limit above the safe range of a number is compared exactly", () => {
    const usd = (v: string) => ({ budgets: { ...FULL.budgets, usd: v } });
    expect(compile([layer("organization", { ...FULL, ...usd("9007199254.740993") }), layer("team", usd("9007199254.740992"))]).limits.cost_microusd).toBe("9007199254740992");
  });

  it("POL-7 a limit with no value in each layer stops the compilation, and the error names it", () => {
    const groups = { budgets: FULL.budgets, waits: FULL.waits, limits: FULL.limits, evidence: FULL.evidence, assurance: FULL.assurance, sandbox: FULL.sandbox };
    for (const [group, fields] of Object.entries(groups))
      for (const field of Object.keys(fields ?? {})) {
        const less = Object.fromEntries(Object.entries(fields ?? {}).filter(([k]) => k !== field));
        const { [group as "budgets"]: _, ...others } = FULL;
        const without = (Object.keys(less).length === 0 ? others : { ...FULL, [group]: less }) as PolicyLayer;
        expect(() => compile([layer("organization", without)]), `${group}.${field}`).toThrow(`no value for ${group}.${field}`);
      }
  });

  it("POL-3 a rule or a missing name in one layer removes a host, and a Git service is never in the result", () => {
    const hosts = (...h: string[]) => ({ network: { hosts: h } });
    const base = { ...FULL, ...hosts("a.example.com", "b.example.com", "c.example.com", "d.example.com", "api.github.com") };
    const p = compile([layer("organization", base), layer("team", hosts("a.example.com", "b.example.com", "c.example.com", "api.github.com")),
      layer("repository", { actions: { "net.fetch": { deny: ["a.example.com"], ask: ["*.b.example.com", "b.example.com"], allow: ["*.example.com"] } } })]);
    expect(p.network.hosts).toEqual(["c.example.com"]);
  });

  it("POL-3 only the organization can select the image, and a pattern in the network list is not valid", () => {
    const image = `other@${hash("x")}`;
    for (const scope of ["team", "repository", "run"] as const) {
      expect(() => readLayer(JSON.stringify({ schema_version: 2, sandbox: { image } }), scope, "f")).toThrow("only the organization can set sandbox.image");
      expect(() => compile([org, layer(scope, { sandbox: { image } })])).toThrow(ConfigurationError);
    }
    for (const h of ["*.example.com", "*", "1.2.3.4"]) expect(() => readLayer(JSON.stringify({ schema_version: 2, network: { hosts: [h] } }), "organization", "f")).toThrow(ConfigurationError);
    expect(() => compile([org, org])).toThrow("two layers");
  });

  it.each([
    ["an unknown field", "schema_version: 2\nactons: {}"], ["a newer version", "schema_version: 3"], ["no version", "tier: 1"], ["an empty text", ""], ["a repeated key", "schema_version: 2\ntier: 0\ntier: 1"],
    ["two documents", "schema_version: 2\n---\nschema_version: 2"], ["an unknown tag", "schema_version: 2\ntier: !x 1"], ["not YAML", "{"], ["an allow of a destructive action", "schema_version: 2\nactions: { fs.delete: { allow: ['**'] } }"],
    ["tier 2", "schema_version: 2\ntier: 2"], ["a very large text", `schema_version: 2\n#${"x".repeat(1024 * 1024)}`],
    ["aliases that grow", `schema_version: 2\na: &a [x,x,x,x,x,x,x,x,x]\n${"bcdef".split("").map((c, i) => `${c}: &${c} [${Array(9).fill(`*${"abcde".charAt(i)}`).join()}]`).join("\n")}`],
  ])("POL-3 a layer with %s is not valid", (_, text) => {
    expect(() => readLayer(text, "repository", "the policy")).toThrow(ConfigurationError);
  });
});
