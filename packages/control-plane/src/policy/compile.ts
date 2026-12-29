// @req POL-3, POL-4, POL-7, POL-15
import {
  POLICY_SCOPES, type PolicyLayer, type PolicyScope, type PolicySnapshot, type PolicySnapshotContent, compileNetwork, effectiveTier, forbiddenFields,
  inEachList, parseUsd, policyFormat, policyHash, toStored, zPolicySnapshot,
} from "@harness/contracts";
import { ConfigurationError } from "../errors.ts";
import { readYaml } from "../yaml.ts";
import { examinePatterns } from "./patterns.ts";

export interface ScopedLayer {
  readonly scope: PolicyScope;
  readonly policy: PolicyLayer;
}

/** One policy file. A file with a field that its layer cannot contain is not valid. */
export function readLayer(text: string, scope: PolicyScope, where: string): ScopedLayer {
  const policy = readYaml(text, where, (data) => policyFormat.read(data));
  examineFields({ scope, policy }, where);
  return { scope, policy };
}

function examineFields({ scope, policy }: ScopedLayer, where: string): void {
  const forbidden = forbiddenFields(scope, policy);
  if (forbidden.length > 0) throw new ConfigurationError(`${where} is not correct: only the organization can set ${forbidden.join(", ")}`);
  examinePatterns(policy, where);
}

type Fields<K extends "budgets" | "waits" | "sandbox"> = NonNullable<PolicyLayer[K]>;

/** Makes the snapshot of one run (POL-15). If a value is absent in all layers, there is no snapshot, and the run does not start (POL-7). */
export function compile(given: readonly ScopedLayer[]): PolicySnapshot {
  // The order has an effect on `keep_days` and on the hash, so it does not depend on the caller.
  const layers = POLICY_SCOPES.flatMap((scope) => given.filter((l) => l.scope === scope)).map(({ scope, policy }) => ({ scope, policy }));
  if (new Set(layers.map((l) => l.scope)).size !== layers.length) throw new ConfigurationError("the policy has two layers with the same scope");
  for (const l of layers) examineFields(l, `the layer ${l.scope}`);
  const policies = layers.map((l) => l.policy);
  const absent: string[] = [];

  function values<T>(name: string, of: (p: PolicyLayer) => T | undefined): T[] {
    const found = policies.map(of).filter((v) => v !== undefined);
    if (found.length === 0) absent.push(name);
    return found;
  }
  const smallest = (name: string, of: (p: PolicyLayer) => number | undefined) => Math.min(...values(name, of));
  const budget = (k: Exclude<keyof Fields<"budgets">, "usd">) => smallest(`budgets.${k}`, (p) => p.budgets?.[k]);
  const wait = (k: keyof Fields<"waits">) => smallest(`waits.${k}`, (p) => p.waits?.[k]);
  const size = (k: Exclude<keyof Fields<"sandbox">, "image">) => smallest(`sandbox.${k}`, (p) => p.sandbox?.[k]);
  // Money is compared as an exact integer, not as a number.
  const money = (name: string, of: (p: PolicyLayer) => string | number | undefined) => {
    const [first, ...more] = values(name, of).map(parseUsd);
    return first === undefined ? "0" : toStored(more.reduce((a, b) => (b < a ? b : a), first));
  };

  const content = {
    schema_version: 1,
    tier: effectiveTier(policies),
    minimum_assurance: values("assurance.minimum", (p) => p.assurance?.minimum).sort().at(-1),
    engines: inEachList(policies.map((p) => p.engines)),
    models: inEachList(policies.map((p) => p.models)),
    limits: {
      steps: budget("steps"), cost_microusd: money("budgets.usd", (p) => p.budgets?.usd), active_minutes: budget("minutes"), tool_seconds: budget("tool_seconds"),
      repair_cycles: budget("repair_cycles"), plan_revisions: budget("plan_revisions"), questions: budget("questions"), child_depth: budget("child_depth"),
      person_day_microusd: money("limits.usd_per_person_per_day", (p) => p.limits?.usd_per_person_per_day),
      open_agent_prs: smallest("limits.open_agent_prs", (p) => p.limits?.open_agent_prs),
    },
    waits: { decision_minutes: wait("decision_minutes"), question_minutes: wait("question_minutes") },
    keep_days: values("evidence.keep_days", (p) => p.evidence?.keep_days)[0],
    sandbox: { image: values("sandbox.image", (p) => p.sandbox?.image)[0], cpus: size("cpus"), memory_mb: size("memory_mb"), processes: size("processes"), disk_mb: size("disk_mb") },
    network: compileNetwork(policies),
    server_tools: inEachList(policies.map((p) => p.server_tools), (a, b) => a.format === b.format && a.name === b.name),
    layers,
  };
  if (absent.length > 0) throw new ConfigurationError(`the policy has no value for ${absent.join(", ")}. Without it, no run can start`);
  // The schema examines the result, so a mistake here cannot make a snapshot with an incorrect form.
  return zPolicySnapshot.parse({ ...content, hash: policyHash(content as PolicySnapshotContent) });
}
