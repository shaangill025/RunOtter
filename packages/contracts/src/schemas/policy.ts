// @req POL-3, POL-7, POL-8, POL-14, POL-19, POL-21
import { z } from "zod";
import type { Sha256 } from "../formats/canonical.ts";
import { MoneyError, type MicroUsd, parseUsd } from "../formats/money.ts";
import { VersionedSchema } from "../formats/version.ts";
import { ACTION_KINDS, type ActionKind, type DecisionValue, baseClass, isAtLeast, zActionClass } from "./action.ts";
import { type AssuranceLevel, zAssuranceLevel, zCount, zId, zPositive, zText, zVersion1 } from "./common.ts";

const zUsd = z.union([z.string(), z.number()]).refine((v) => {
  try {
    parseUsd(v);
    return true;
  } catch (e) {
    if (e instanceof MoneyError) return false;
    throw e;
  }
}, "not a USD amount with a maximum of six decimal places");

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

/** One layer of the policy: a file of the organization, team, or repository. A field that is absent gives no value. */
export const zPolicyLayer = z
  .strictObject({
    schema_version: zVersion1,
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
  })
  .superRefine((p, ctx) => {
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
  });
export type PolicyLayer = z.infer<typeof zPolicyLayer>;
export const policyFormat = new VersionedSchema<PolicyLayer>("policy", { version: 1, schema: zPolicyLayer });

/** The strictness order for rules in one layer and for layers: the last one that matches has priority. */
export const DECISION_ORDER: readonly DecisionValue[] = ["allow", "ask", "deny"];

/** The decision if no layer has a rule that matches. The baseline exclusions of POL-22 have priority over it. */
export function defaultDecision(kind: ActionKind, inWorktree: boolean): { decision: DecisionValue; rule_id: string } {
  return { decision: kind === "fs.read" && inWorktree ? "allow" : "deny", rule_id: `default.${kind}` };
}

/** The limits of a run. All are necessary: a run without a limit must not start. */
export interface RunLimits {
  steps: number;
  cost: MicroUsd;
  activeMinutes: number;
  toolSeconds: number;
  repairCycles: number;
  planRevisions: number;
  questions: number;
  childDepth: number;
  costPerPersonPerDay: MicroUsd;
  openAgentPrs: number;
}

/** The snapshot of POL-15. The control plane of M2 makes it from the layers. It does not change during a run. */
export interface CompiledPolicy {
  readonly hash: Sha256;
  readonly tier: Tier;
  readonly minimumAssurance: AssuranceLevel;
  readonly engines: readonly string[];
  readonly models: readonly string[];
  readonly limits: Readonly<RunLimits>;
  readonly layers: readonly { scope: "organization" | "team" | "repository" | "run"; policy: PolicyLayer }[];
}

/** If more than one layer gives a tier, the lowest applies. If none gives a tier, it is 0. */
export function effectiveTier(layers: readonly PolicyLayer[]): Tier {
  const tiers = layers.flatMap((l) => (l.tier === undefined ? [] : [l.tier]));
  return tiers.length > 0 && !tiers.includes(0) ? 1 : 0;
}
