// @req RUN-29
import { z } from "zod";
import { zId, zSha256, zText, zTimestamp } from "./common.ts";

/** The states that can wait for a decision, and that the run goes back to. */
export const zDecisionOrigin = z.enum(["planning", "running", "checking", "repairing"]);
export type DecisionOrigin = z.infer<typeof zDecisionOrigin>;

const common = {
  id: zId,
  run_id: zId,
  /** The person for whom the run operates (RUN-6). */
  actor_id: zId,
  from_state: zDecisionOrigin,
  requested_at: zTimestamp,
  expires_at: zTimestamp,
};

export const zPendingDecision = z
  .discriminatedUnion("kind", [
    z.strictObject({ ...common, kind: z.literal("permission"), action_digest: zSha256, rule_id: zText }),
    z.strictObject({ ...common, kind: z.literal("question"), question: zText, blocking: z.boolean() }),
    z.strictObject({
      ...common,
      kind: z.literal("verification"),
      from_state: z.literal("checking"),
      cause: z.enum(["test-removed", "dependency-or-test-config-changed"]),
      paths: z.array(zText).min(1),
    }),
  ])
  .refine((d) => Date.parse(d.expires_at) > Date.parse(d.requested_at), "the expiry time is not after the request");
export type PendingDecision = z.infer<typeof zPendingDecision>;
