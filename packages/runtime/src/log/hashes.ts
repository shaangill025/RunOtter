// @req EVT-4
import { type EventType, type Payload, type Sha256, configHash, manifestHash, planHash, policyHash, taskHash } from "@harness/contracts";

/** From each hash of the caller to the hash of the same data without its secrets. It is for one append only. */
class Changes {
  readonly #new = new Map<Sha256, Sha256>();

  /** A reference to different data of the same append. A hash that is not known here does not change. */
  now(hash: Sha256): Sha256 {
    return this.#new.get(hash) ?? hash;
  }
  own(before: Sha256, after: Sha256): Sha256 {
    this.#new.set(before, after);
    return after;
  }
}

/**
 * All fields with a hash of data that the log contains. The order is important: a type is after each type that it refers to.
 * `action.digest` is not here, because the contracts do not say how it is calculated. The caller must hide secrets first.
 */
const HASHES: { readonly [T in EventType]?: (p: Payload<T>, c: Changes) => Payload<T> } = {
  "run.state": (p, c) => ("init" in p ? { ...p, init: { ...p.init, task_hash: c.own(p.init.task_hash, taskHash(p.init.task)) } } : p),
  "decision.resolved": (p, c) =>
    p.kind === "question" && p.task !== undefined && p.task_hash !== undefined ? { ...p, task_hash: c.own(p.task_hash, taskHash(p.task)) } : p,
  "policy.recorded": ({ policy }, c) => ({ policy: { ...policy, hash: c.own(policy.hash, policyHash(policy)) } }),
  "context.delivered": (p, c) => {
    const previous = p.manifest.previous_manifest_hash;
    const manifest = previous === undefined ? p.manifest : { ...p.manifest, previous_manifest_hash: c.now(previous) };
    return { ...p, manifest, manifest_hash: c.own(p.manifest_hash, manifestHash(manifest)) };
  },
  "config.recorded": (p, c) => {
    const identity = { ...p.identity, policy_hash: c.now(p.identity.policy_hash), first_manifest_hash: c.now(p.identity.first_manifest_hash) };
    return { ...p, identity, config_hash: c.own(p.config_hash, configHash(identity)) };
  },
  "plan.proposed": (p, c) => {
    const plan = { ...p.plan, task_hash: c.now(p.plan.task_hash) };
    return { ...p, plan, plan_hash: c.own(p.plan_hash, planHash(plan)) };
  },
  "plan.revision_requested": (p, c) => ({ ...p, plan_hash: c.now(p.plan_hash) }),
  "plan.approved": (p, c) => ({ ...p, plan_hash: c.now(p.plan_hash) }),
  "plan.refused": (p, c) => ({ ...p, plan_hash: c.now(p.plan_hash) }),
  "plan.invalidated": (p, c) =>
    p.cause === "task_changed" ? { ...p, plan_hash: c.now(p.plan_hash), task_hash: c.now(p.task_hash) } : { ...p, plan_hash: c.now(p.plan_hash) },
  "action.decision": (p, c) => ({ ...p, policy_hash: c.now(p.policy_hash) }),
};
const ORDER = Object.keys(HASHES) as EventType[];

export interface Draft { readonly type: EventType; readonly payload: unknown }

/**
 * The hashes of one append after its secrets are hidden. Before that, the hashes of the caller must agree with its data.
 * It changes only the fields above. A hash in a text, for example in an answer, stays as it is.
 */
export function withNewHashes(drafts: readonly Draft[]): Draft[] {
  const changes = new Changes();
  const result = [...drafts];
  for (const type of ORDER) {
    // The payload has the type of its event: the writer examined it. TypeScript cannot follow this lookup.
    const renew = HASHES[type] as (payload: unknown, c: Changes) => unknown;
    for (const [i, d] of drafts.entries()) if (d.type === type) result[i] = { type, payload: renew(d.payload, changes) };
  }
  return result;
}
