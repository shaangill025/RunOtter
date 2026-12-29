// @req POL-12
import { type EventOf, type EventType, type GateDecision, type Phase, type RunEvent, eventFormat, isRunEvent } from "@harness/contracts";
import { ConfigurationError } from "../errors.ts";
import type { ScopedLayer } from "./compile.ts";
import { evaluate } from "./evaluate.ts";

export interface ReplayDifference {
  readonly seq: number;
  readonly action: string;
  readonly target: string;
  readonly recorded: GateDecision;
  readonly proposed: GateDecision;
}

export interface RunReplay {
  readonly repository: string;
  readonly compared: number;
  /** Decisions that do not come from a rule of a layer: they stay as recorded. */
  readonly kept: number;
  /** The gate gave no answer, or the run stopped before the decision. Nothing can be compared. */
  readonly unknown: number;
  readonly differences: readonly ReplayDifference[];
}

const is = <T extends EventType>(e: RunEvent, type: T): e is RunEvent & EventOf<T> => e.envelope.type === type;

/**
 * Applies a proposed repository layer to the recorded actions of one run. A baseline decision stays, because the log does
 * not contain the result of the secret scan for a file. A revocation is before each rule, so it stays too.
 */
export function replayPolicy(stored: readonly unknown[], proposal: ScopedLayer): RunReplay {
  let repository = "", engine = "", phase: Phase | undefined, layers: ScopedLayer[] | undefined;
  let requested = 0, compared = 0, kept = 0, unknown = 0;
  const differences: ReplayDifference[] = [];
  for (const e of stored) {
    const event = eventFormat.read(e);
    if (!isRunEvent(event)) throw new ConfigurationError("the run contains an event that is not for a run");
    if (is(event, "run.state")) {
      const { payload: p } = event;
      if (p.to === "created") ({ repository, engine } = p.init);
      else if (p.to === "planning" || p.to === "running" || p.to === "repairing") phase = p.to;
      // In `checking`, only the publication asks, and it has no phase.
      else if (p.to === "checking") phase = undefined;
    } else if (is(event, "policy.recorded")) {
      layers = [...event.payload.policy.layers.filter((l) => l.scope !== proposal.scope), proposal];
    } else if (is(event, "action.requested")) {
      requested++;
    } else if (is(event, "action.decision")) {
      const { action, decision, rule_id } = event.payload;
      requested--;
      if (layers === undefined) throw new ConfigurationError("the run has a decision, but no policy snapshot");
      if (rule_id === "gate.unavailable") unknown++;
      else if (/^(?:baseline|revocation)\./.test(rule_id)) kept++;
      else {
        compared++;
        const proposed = evaluate(action, { layers, ...(phase === undefined ? {} : { phase }), engine, secretFound: false, revocations: [] });
        if (proposed.decision !== decision) differences.push({ seq: event.envelope.seq, action: action.kind, target: action.target, recorded: { decision, rule_id }, proposed });
      }
    }
  }
  return { repository, compared, kept, unknown: unknown + Math.max(0, requested), differences };
}
