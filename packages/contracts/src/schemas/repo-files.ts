// @req POL-11, SEC-6
import { z } from "zod";
import { VersionedSchema } from "../formats/version.ts";
import { zActionKind, zDecisionValue } from "./action.ts";
import { isUnique, zPhase, zText, zVersion1 } from "./common.ts";

/** `.harness/policy-tests.yaml`: actions with the expected decision of the compiled policy. */
export const zPolicyTests = z.strictObject({
  schema_version: zVersion1,
  cases: z.array(
    z
      .strictObject({
        name: zText,
        action: zActionKind,
        target: zText,
        forced: z.literal(true).optional(),
        phase: zPhase.default("running"),
        expect: zDecisionValue,
        /** If present, the rule ID must agree too. */
        rule_id: zText.optional(),
      })
      .refine((c) => c.forced === undefined || c.action === "git.push", "only git.push can be forced"),
  ).refine((c) => isUnique(c.map((x) => x.name)), "a name is used two times"),
});
export type PolicyTests = z.infer<typeof zPolicyTests>;
export const policyTestsFormat = new VersionedSchema<PolicyTests>("policy tests", { version: 1, schema: zPolicyTests });

/** `.harness/secret-exceptions.yaml`: findings of the secret scan that a person permitted. Never the value. */
export const zSecretExceptions = z.strictObject({
  schema_version: zVersion1,
  exceptions: z.array(z.strictObject({ fingerprint: zText, reason: zText })).refine((e) => isUnique(e.map((x) => x.fingerprint)), "a fingerprint is named two times"),
});
export type SecretExceptions = z.infer<typeof zSecretExceptions>;
export const secretExceptionsFormat = new VersionedSchema<SecretExceptions>("secret exceptions", { version: 1, schema: zSecretExceptions });
