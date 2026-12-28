// @req POL-3, POL-7, POL-8, POL-14, POL-15, POL-17, POL-19, POL-21, SBX-3, GW-5
import { z } from "zod";
import { type Sha256, hashData } from "../formats/canonical.ts";
import { isGitServiceHost, isHostName, isHostPattern } from "../formats/hosts.ts";
import { zMicroUsd, zUsd } from "../formats/money.ts";
import { VersionedSchema } from "../formats/version.ts";
import { ACTION_KINDS, type ActionKind, type DecisionValue, baseClass, isAtLeast, zActionClass } from "./action.ts";
import { isUnique, zAssuranceLevel, zCount, zId, zPositive, zSha256, zText, zVersion1, zVersion2 } from "./common.ts";
import type { Payload } from "./events.ts";
import { zModelFormat } from "./models.ts";
import { matchesRule } from "./rules.ts";

const zPatterns = z.array(zText);
const zActionRules = z.strictObject({
  class: zActionClass.optional(),
  allow: zPatterns.optional(),
  ask: zPatterns.optional(),
  deny: zPatterns.optional(),
});

/** 0 plan only, 1 PR with a human merge. */
export const zTier = z.union([z.literal(0), z.literal(1)]);
export type Tier = z.infer<typeof zTier>;

const layerFields = {
  tier: zTier.optional(),
  assurance: z.strictObject({ minimum: zAssuranceLevel }).optional(),
  engines: z.array(zId).optional(),
  models: z.array(zId).optional(),
  actions: z.partialRecord(z.enum(ACTION_KINDS), zActionRules).optional(),
  budgets: z
    .strictObject({
      steps: zPositive, usd: zUsd, minutes: zPositive, tool_seconds: zPositive,
      repair_cycles: zCount, plan_revisions: zCount, questions: zCount, child_depth: zCount,
    })
    .partial()
    .optional(),
  waits: z.strictObject({ decision_minutes: zPositive, question_minutes: zPositive }).partial().optional(),
  limits: z.strictObject({ usd_per_person_per_day: zUsd, open_agent_prs: zCount }).partial().optional(),
  evidence: z.strictObject({ keep_days: zPositive }).optional(),
};

function examineActions(p: { actions?: Partial<Record<ActionKind, z.infer<typeof zActionRules>>> | undefined }, ctx: z.RefinementCtx): void {
  for (const kind of ACTION_KINDS) {
    const rules = p.actions?.[kind];
    if (rules === undefined) continue;
    const base = baseClass(kind);
    const path = ["actions", kind];
    if (rules.class !== undefined && !isAtLeast(rules.class, base))
      ctx.addIssue({ code: "custom", path: [...path, "class"], message: `the class cannot be less strict than ${base}` });
    if ((rules.class ?? base) === "destructive" && rules.allow !== undefined)
      ctx.addIssue({ code: "custom", path: [...path, "allow"], message: "a rule cannot allow a destructive action" });
  }
}

/** A pattern with an incorrect form would match nothing, and nobody would see that the rule has no effect (POL-19). */
function examineHostPatterns(p: { actions?: Partial<Record<ActionKind, z.infer<typeof zActionRules>>> | undefined }, ctx: z.RefinementCtx): void {
  for (const effect of ["allow", "ask", "deny"] as const)
    for (const [i, pattern] of (p.actions?.["net.fetch"]?.[effect] ?? []).entries())
      if (!isHostPattern(pattern)) ctx.addIssue({ code: "custom", path: ["actions", "net.fetch", effect, i], message: "a host pattern is a full name, or `*.` and a name" });
}

/** Version 1 was released with M1. It must not change (DAT-4). */
const zPolicyLayerV1 = z.strictObject({ schema_version: zVersion1, ...layerFields }).superRefine(examineActions);

/** An image name with its digest, for example `ghcr.io/my-co/sandbox@sha256:...`. A tag can change, so it is refused. */
export const zImage = z.string().regex(/^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/).refine((s) => !/:[^/]*@/.test(s.replace(/^[^/]*:\d+\//, "")), "a tag is not permitted");
const zHosts = z.array(z.string().refine(isHostName, "a list of the network needs full host names, with no pattern and no address")).refine(isUnique, "a host is named two times");
/** A tool that a provider executes on its servers (GW-5). */
export const zServerTool = z.strictObject({ format: zModelFormat, name: zText });
export type ServerTool = z.infer<typeof zServerTool>;
const sandboxLimits = { cpus: zPositive, memory_mb: zPositive, processes: zPositive, disk_mb: zPositive };

/** One layer of the policy: a file of the organization, team, or repository. A field that is absent gives no value. */
export const zPolicyLayer = z
  .strictObject({
    schema_version: zVersion2,
    ...layerFields,
    sandbox: z.strictObject({ image: zImage, ...sandboxLimits }).partial().optional(),
    /** The lists of the proxy. A rule for `net.fetch` does not open it. */
    network: z.strictObject({ hosts: zHosts, check_hosts: zHosts }).partial().optional(),
    server_tools: z.array(zServerTool).optional(),
  })
  .superRefine(examineActions)
  .superRefine(examineHostPatterns);
export type PolicyLayer = z.infer<typeof zPolicyLayer>;
export const policyFormat = new VersionedSchema<PolicyLayer>("policy", { version: 2, schema: zPolicyLayer }, {
  // A host pattern of version 1 with an incorrect form had no effect. It is refused here, so that the person sees it.
  1: (v) => zPolicyLayer.parse({ ...zPolicyLayerV1.parse(v), schema_version: 2 }),
});

export const POLICY_SCOPES = ["organization", "team", "repository", "run"] as const;
export type PolicyScope = (typeof POLICY_SCOPES)[number];

/** The fields that a layer with this scope cannot contain: a repository must not select its own image. */
export function forbiddenFields(scope: PolicyScope, layer: PolicyLayer): string[] {
  return scope !== "organization" && layer.sandbox?.image !== undefined ? ["sandbox.image"] : [];
}

/** The strictness order for rules in one layer and for layers: the last one that matches has priority. */
export const DECISION_ORDER: readonly DecisionValue[] = ["allow", "ask", "deny"];

/** The decision if no layer has a rule that matches. The baseline exclusions of POL-22 have priority over it. */
export function defaultDecision(kind: ActionKind, inWorktree: boolean): { decision: DecisionValue; rule_id: string } {
  return { decision: kind === "fs.read" && inWorktree ? "allow" : "deny", rule_id: `default.${kind}` };
}

/**
 * The policy of one run after the compilation of its layers (POL-15). It does not change during the run.
 * Each limit is necessary: a run without a limit must not start (POL-7). It contains no price and no credential.
 */
const zSnapshotContent = z.strictObject({
  schema_version: zVersion1,
  tier: zTier,
  /** Recorded only. It has an effect from M3 (ASR-2). */
  minimum_assurance: zAssuranceLevel,
  engines: z.array(zId),
  models: z.array(zId),
  limits: z.strictObject({
    steps: zPositive, cost_microusd: zMicroUsd, active_minutes: zPositive, tool_seconds: zPositive,
    repair_cycles: zCount, plan_revisions: zCount, questions: zCount, child_depth: zCount,
    person_day_microusd: zMicroUsd, open_agent_prs: zCount,
  }),
  waits: z.strictObject({ decision_minutes: zPositive, question_minutes: zPositive }),
  keep_days: zPositive,
  sandbox: z.strictObject({ image: zImage, ...sandboxLimits }),
  /** The results of `compileNetwork`. */
  network: z.strictObject({ hosts: zHosts, check_hosts: zHosts }),
  server_tools: z.array(zServerTool),
  layers: z.array(z.strictObject({ scope: z.enum(POLICY_SCOPES), policy: zPolicyLayer })),
});
export type PolicySnapshotContent = z.infer<typeof zSnapshotContent>;

export function policyHash({ hash: _, ...content }: PolicySnapshotContent & { hash?: Sha256 }): Sha256 {
  return hashData(content);
}

export const zPolicySnapshot = z
  .strictObject({ ...zSnapshotContent.shape, hash: zSha256 })
  .refine((p) => p.hash === policyHash(p), "hash is not the hash of the snapshot")
  .refine((p) => p.network.check_hosts.every((h) => p.network.hosts.includes(h)), "check_hosts contains a host that is not in hosts")
  .refine((p) => !p.network.hosts.some(isGitServiceHost), "the network list contains a Git service");
export type PolicySnapshot = z.infer<typeof zPolicySnapshot>;
/** The name of SPEC.md for the same data in the interfaces. */
export type CompiledPolicy = PolicySnapshot;
export type CompiledNetwork = PolicySnapshot["network"];

/** Only a name that each list contains. With no list, there is no name. */
export function inEachList<T>(lists: readonly (readonly T[] | undefined)[], same: (a: T, b: T) => boolean = (a, b) => a === b): T[] {
  const [first, ...rest] = lists.filter((l) => l !== undefined);
  return (first ?? []).filter((x) => rest.every((l) => l.some((y) => same(x, y))));
}

/** The lists of the proxy for the layers of a run. A `deny` or `ask` rule for `net.fetch` also removes a host. */
export function compileNetwork(layers: readonly PolicyLayer[]): CompiledNetwork {
  const refused = layers.flatMap((l) => [...(l.actions?.["net.fetch"]?.deny ?? []), ...(l.actions?.["net.fetch"]?.ask ?? [])]);
  const hosts = inEachList(layers.map((l) => l.network?.hosts)).filter((h) => !isGitServiceHost(h) && !refused.some((p) => matchesRule("net.fetch", p, h, "deny")));
  return { hosts, check_hosts: inEachList(layers.map((l) => l.network?.check_hosts)).filter((h) => hosts.includes(h)) };
}

export type Revocation = Payload<"revocation.added">;

/** The lists without the hosts of the revocations. The snapshot does not change (POL-17). */
export function effectiveNetwork(network: CompiledNetwork, revocations: readonly Revocation[]): CompiledNetwork {
  const removed = revocations.flatMap(({ effect: e }) => (e.type === "deny" && e.action === "net.fetch" ? e.patterns : []));
  const keep = (h: string) => !removed.some((p) => matchesRule("net.fetch", p, h, "deny"));
  return { hosts: network.hosts.filter(keep), check_hosts: network.check_hosts.filter(keep) };
}

/** If more than one layer gives a tier, the lowest applies. If none gives a tier, it is 0. */
export function effectiveTier(layers: readonly PolicyLayer[]): Tier {
  const tiers = layers.flatMap((l) => (l.tier === undefined ? [] : [l.tier]));
  return tiers.length > 0 && !tiers.includes(0) ? 1 : 0;
}
