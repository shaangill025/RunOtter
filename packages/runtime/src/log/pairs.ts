// @req EVT-12, RUN-12, EVT-11
import type { Cause, EventType, Payload, RunEvent } from "@harness/contracts";

const is = <T extends EventType>(e: RunEvent, type: T): e is Extract<RunEvent, { envelope: { type: T } }> => e.envelope.type === type;

function changeOf(e: RunEvent): { from: string; to: string; cause: Cause } | undefined {
  return is(e, "run.state") && "cause" in e.payload ? e.payload : undefined;
}

interface Need {
  readonly text: string;
  /** Where the other event must be. The replay examines all other rules of the order. */
  readonly place: "before" | "after";
  readonly is: (other: RunEvent) => boolean;
}

const change = (...causes: Cause[]): Need => ({
  text: `run.state with the cause ${causes.join(" or ")}`, place: "after", is: (o) => { const c = changeOf(o); return c !== undefined && causes.includes(c.cause); },
});
const ends = (e: RunEvent): boolean => is(e, "engine.session") && e.payload.event === "ended" && e.payload.result === "completed" && e.payload.phase !== "planning";
const isDenial = (r: Payload<"decision.resolved">): boolean => r.kind === "verification" && r.result === "deny";

/** What must be in the same append as this event (plan-shared.md). A crash between them would stop the run for all time. */
function needsOf(e: RunEvent): readonly Need[] {
  if (is(e, "config.recorded"))
    return [{ text: "context.delivered for the first manifest", place: "after", is: (o) => is(o, "context.delivered") && o.payload.manifest_hash === e.payload.identity.first_manifest_hash }, change("prepared")];
  if (is(e, "plan.proposed")) return [change("plan_proposed")];
  if (is(e, "plan.approved")) return [change("plan_approved")];
  if (is(e, "plan.refused")) return [change("plan_refused")];
  // One revision above the limit makes the run fail (POL-7).
  if (is(e, "plan.revision_requested")) return [change("plan_revision_requested", "limit_reached")];
  if (is(e, "plan.invalidated")) return [change("approval_invalid", "limit_reached")];
  if (is(e, "decision.requested")) return [change("decision_requested")];
  if (is(e, "decision.resolved")) {
    const id = e.payload.decision_id;
    const next = change("decision_resolved", "decision_expired", "approval_invalid", "limit_reached");
    return isDenial(e.payload)
      ? [next, { text: "the failed check.result of the person", place: "after", is: (o) => is(o, "check.result") && o.payload.source.type === "person" && o.payload.source.decision_id === id }]
      : [next];
  }
  if (ends(e)) return [{ text: "candidate.created", place: "after", is: (o) => is(o, "candidate.created") }, change("session_ended")];
  if (is(e, "candidate.created")) return [{ text: "engine.session with the end of a completed session", place: "before", is: ends }, change("session_ended")];
  if (is(e, "publication.completed")) return [change("checks_passed")];
  const c = changeOf(e);
  if (c?.from === "pr_open" && (c.cause === "pr_merged" || c.cause === "pr_closed")) return [{ text: "run.finalized", place: "after", is: (o) => is(o, "run.finalized") }];
  return [];
}

/** The first event of an append that is there without its partner, for a person. */
export function incompletePair(events: readonly RunEvent[]): string | undefined {
  for (const [i, e] of events.entries())
    for (const need of needsOf(e))
      if (!(need.place === "after" ? events.slice(i + 1) : events.slice(0, i)).some(need.is))
        return `${e.envelope.type} needs ${need.text} ${need.place} it in the same append`;
  return undefined;
}
