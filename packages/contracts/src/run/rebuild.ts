// @req POL-15, RUN-9, RUN-10, SEC-6, EVT-8, EVT-9, EVT-10, EVT-11, EVT-12, GW-9, RUN-18, RUN-19, RUN-36
import type { Sha256 } from "../formats/canonical.ts";
import { type MicroUsd, ZERO, addMoney, fromStored, subtractMoney } from "../formats/money.ts";
import type { PendingDecision } from "../schemas/decision.ts";
import { type EventType, type RunEvent, type RunInit, eventFormat, isRunEvent, recordDigest } from "../schemas/events.ts";
import type { ConfigIdentity } from "../schemas/config-identity.ts";
import type { Plan } from "../schemas/plan.ts";
import type { PolicySnapshot } from "../schemas/policy.ts";
import type { Proof, Task } from "../schemas/task.ts";
import { type Resolution, causeAfter } from "./decisions.ts";
import { type RunState, isEndState } from "./states.ts";
import { transition } from "./transitions.ts";

/** The events do not describe a possible run. The runtime must not continue such a run. */
export class ReplayError extends Error {
  override readonly name = "ReplayError";
  readonly position: number;
  constructor(position: number, reason: string) {
    super(`event ${position}: ${reason}`);
    this.position = position;
  }
}

export interface RunSnapshot {
  readonly org_id: string;
  readonly team_id: string;
  readonly run_id: string;
  readonly state: RunState;
  readonly init: RunInit;
  /** The newest task. An answer with `--task` changes it. */
  readonly task: Task;
  readonly task_hash: Sha256;
  /** From `policy.recorded`. The run uses it after a crash (POL-15). */
  readonly policy?: PolicySnapshot;
  readonly config?: { identity: ConfigIdentity; hash: Sha256 };
  readonly plans: readonly Plan[];
  readonly approved_plan_id?: string;
  readonly pending?: PendingDecision;
  readonly resolved_decision_ids: ReadonlySet<string>;
  readonly counters: { readonly plan_revisions: number; readonly repair_cycles: number; readonly questions: number };
  readonly candidate_commit?: string;
  /** The results of the current verification cycle, by check ID. A new `checking` after a session starts an empty list. */
  readonly checks: ReadonlyMap<string, "passed" | "failed">;
  /** Present after `publication.completed`, also if a crash prevented the change to `pr_open`. */
  readonly pr_id?: string;
  readonly open_reservations: ReadonlyMap<string, MicroUsd>;
  readonly settled_cost: MicroUsd;
  /** The settlements that a reconciliation can still correct: the event ID and the settled amount (GW-9). */
  readonly uncertain_settlements: ReadonlyMap<string, MicroUsd>;
  readonly finalized: boolean;
  readonly last_seq: number;
}

type Draft = { -readonly [K in keyof RunSnapshot]: RunSnapshot[K] } & {
  /** The answer to the newest plan. The next `run.state` uses it. */
  planAnswer?: "approved" | "refused" | "revision" | undefined;
  /** The resolved decision that the run did not leave yet. */
  resolved?: { decision: PendingDecision; resolution: Resolution } | undefined;
  planIsNew: boolean;
  newestPlanHash?: Sha256;
  invalidated: boolean;
  /** A reference names an event or a reservation by its ID, so no ID can have two meanings in one run. */
  readonly eventIds: Set<string>;
  /** The newest scan of the start commit and of the candidate commit (SEC-6). */
  readonly scans: Map<"start" | "publication", { commit: string; clean: boolean }>;
  sessionStarted: boolean;
  /** `candidate.created` occurred in the current session. */
  candidateIsNew: boolean;
  /** The candidate commits that a person denied (RUN-29), with the decision. */
  readonly denied: Map<string, string>;
  readonly reservationIds: Set<string>;
};

const AFTER_END: ReadonlySet<EventType> = new Set<EventType>([
  "run.finalized", "budget.settled", "budget.released", "model.call", "engine.session", "action.completed", "action.failed",
]);
const AFTER_FINALIZED: ReadonlySet<EventType> = new Set<EventType>(["outcome", "budget.reconciled"]);

/** The storage port uses the same rule for an append after `run.finalized`. */
export function isPermittedAfterFinalized(type: EventType): boolean {
  return AFTER_FINALIZED.has(type);
}

/**
 * Builds the state of one run from its stored events only.
 * It accepts the events up to each point, because a crash can occur between two events.
 */
export function rebuildRun(stored: readonly unknown[]): RunSnapshot {
  let run: Draft | undefined;
  for (const [i, raw] of stored.entries()) {
    const position = i + 1;
    const refuse = (reason: string): never => {
      throw new ReplayError(position, reason);
    };
    const event = eventFormat.read(raw);
    if (!isRunEvent(event)) return refuse("it is not an event of a run");
    if (event.envelope.seq !== position) refuse(`the sequence number is ${event.envelope.seq}`);
    if (run === undefined) {
      run = start(event) ?? refuse("the first event must be run.state with the state created");
      continue;
    }
    checkEnvelope(run, event, refuse);
    apply(run, event, () => recordDigest(stored.slice(0, i)), refuse);
    run.last_seq = position;
  }
  if (run === undefined) throw new ReplayError(0, "a run needs at least one event");
  const { planAnswer, resolved, planIsNew, newestPlanHash, invalidated, eventIds, reservationIds, candidateIsNew, denied, scans, sessionStarted, ...snapshot } = run;
  return snapshot;
}

type Refuse = (reason: string) => never;

function start({ envelope, payload }: RunEvent): Draft | undefined {
  if (!("init" in payload) || envelope.config_hash !== undefined) return undefined;
  const { init } = payload;
  return {
    org_id: envelope.org_id, team_id: envelope.team_id, run_id: envelope.run_id, state: "created", init,
    task: init.task, task_hash: init.task_hash, plans: [], resolved_decision_ids: new Set(),
    counters: { plan_revisions: 0, repair_cycles: 0, questions: 0 },
    checks: new Map(), open_reservations: new Map(), settled_cost: ZERO, uncertain_settlements: new Map(), finalized: false, last_seq: 1,
    planIsNew: false, invalidated: false, eventIds: new Set([envelope.id]), reservationIds: new Set(), candidateIsNew: false, denied: new Map(),
    scans: new Map(), sessionStarted: false,
  };
}

function checkEnvelope(run: Draft, { envelope }: RunEvent, refuse: Refuse): void {
  if (envelope.run_id !== run.run_id || envelope.org_id !== run.org_id || envelope.team_id !== run.team_id)
    refuse("it belongs to a different run");
  if (run.eventIds.has(envelope.id)) refuse("the event ID was used before");
  run.eventIds.add(envelope.id);
  if (envelope.type !== "config.recorded" && envelope.config_hash !== run.config?.hash)
    refuse("config_hash does not agree with config.recorded");
  if (run.finalized && !AFTER_FINALIZED.has(envelope.type)) refuse(`${envelope.type} is not permitted after run.finalized`);
  if (!run.finalized && envelope.type === "outcome") refuse("an outcome needs a finalized run");
  if (!run.finalized && isEndState(run.state) && !AFTER_END.has(envelope.type) && envelope.type !== "budget.reconciled")
    refuse(`${envelope.type} is not permitted in the end state ${run.state}`);
}

const is = <T extends EventType>(e: RunEvent, type: T): e is Extract<RunEvent, { envelope: { type: T } }> => e.envelope.type === type;

/** The `check.result` that shows a criterion. A review by a person has none: the criterion stays open in the PR (RUN-9). */
export function proofCheckId(proof: Proof, criterion: number): string | undefined {
  switch (proof.type) {
    case "red-green":
    case "test":
      return `proof-${criterion}`;
    case "verify":
      return `verify-${proof.script}`;
    case "human-review":
      return undefined;
  }
}

/** Why the current candidate commit cannot be published. The order of the events is checks, publication, `pr_open` (RUN-36). */
function publicationBlocker(run: Draft): string | undefined {
  if (run.approved_plan_id === undefined) return "no plan is approved";
  if (run.candidate_commit === undefined) return "there is no candidate commit";
  if (run.denied.has(run.candidate_commit)) return "a person denied this candidate commit";
  if (run.checks.size === 0) return "no check has a result for this candidate commit";
  const failed = [...run.checks].find(([, result]) => result === "failed");
  if (failed !== undefined) return `the check ${failed[0]} failed`;
  const open = run.task.criteria.map((c, i) => proofCheckId(c.proof, i)).find((id) => id !== undefined && !run.checks.has(id));
  if (open !== undefined) return `the proof ${open} has no result`;
  const scan = run.scans.get("publication");
  return scan?.commit === run.candidate_commit && scan.clean ? undefined : "the candidate commit has no clean secret scan";
}

/** An answer without a changed task keeps the approval (RUN-18, RUN-24). */
const hasChangedTask = (r: Resolution | undefined) => r?.kind === "question" && "task" in r && r.task !== undefined;

function apply(run: Draft, event: RunEvent, digest: () => Sha256, refuse: Refuse): void {
  const newest = run.plans.at(-1);
  const needPlan = (id: string, hash: string, proposedHash: string | undefined) => {
    if (newest?.id !== id || hash !== proposedHash) refuse("it does not name the newest plan");
  };
  // `event.envelope.type` selects the payload, but TypeScript does not narrow a union by a nested field.
  if (is(event, "run.state")) {
    applyState(run, event.payload, refuse);
  } else if (is(event, "policy.recorded")) {
    if (run.state !== "preparing" || run.policy !== undefined || run.config !== undefined) refuse("policy.recorded occurs one time, in preparing, before config.recorded");
    if (event.payload.policy.tier !== run.init.tier) refuse("the policy has a different tier than the run");
    run.policy = event.payload.policy;
  } else if (is(event, "action.decision")) {
    if (event.payload.policy_hash !== run.policy?.hash) refuse("the decision is for a different policy");
  } else if (is(event, "secret.scan")) {
    const { phase, commit_sha, result } = event.payload;
    if (run.state !== (phase === "start" ? "preparing" : "checking") || run.pr_id !== undefined) refuse(`a scan with the phase ${phase} is not possible now`);
    if (commit_sha !== (phase === "start" ? run.init.start_commit : run.candidate_commit)) refuse("the scan is for a different commit");
    run.scans.set(phase, { commit: commit_sha, clean: result === "clean" });
  } else if (is(event, "engine.session")) {
    if (event.payload.event === "started") {
      if (event.payload.volume !== undefined && !run.sessionStarted) refuse("only a recovery can make the volume again");
      run.sessionStarted = true;
    }
  } else if (is(event, "config.recorded")) {
    if (run.state !== "preparing" || run.config !== undefined) refuse("config.recorded occurs one time, in preparing");
    if (event.envelope.config_hash !== event.payload.config_hash) refuse("the envelope has a different config_hash");
    if (event.payload.identity.policy_hash !== run.policy?.hash) refuse("policy.recorded with the same hash is necessary first");
    run.config = { identity: event.payload.identity, hash: event.payload.config_hash };
  } else if (is(event, "plan.proposed")) {
    const { plan } = event.payload;
    if (run.state !== "planning") refuse("a plan is only possible in planning");
    if (plan.run_id !== run.run_id || plan.version !== run.plans.length + 1 || run.plans.some((p) => p.id === plan.id))
      refuse("the plan has an incorrect run, version, or ID");
    if (plan.task_hash !== run.task_hash) refuse("the plan is for a different task");
    if (run.planIsNew) refuse("a proposed plan waits for the approval state");
    run.plans = [...run.plans, plan];
    run.planIsNew = true;
    run.invalidated = false;
    run.newestPlanHash = event.payload.plan_hash;
    delete run.approved_plan_id;
  } else if (is(event, "plan.approved") || is(event, "plan.refused") || is(event, "plan.revision_requested")) {
    if (run.state !== "awaiting_plan_approval" || run.planAnswer !== undefined) refuse("no plan waits for an answer");
    needPlan(event.payload.plan_id, event.payload.plan_hash, run.newestPlanHash);
    if (is(event, "plan.approved")) {
      run.planAnswer = "approved";
      run.approved_plan_id = event.payload.plan_id;
    } else if (is(event, "plan.refused")) run.planAnswer = "refused";
    else {
      run.planAnswer = "revision";
      run.counters = { ...run.counters, plan_revisions: run.counters.plan_revisions + 1 };
    }
  } else if (is(event, "plan.invalidated")) {
    if (run.approved_plan_id !== event.payload.plan_id) refuse("the plan is not approved");
    if (run.pr_id !== undefined) refuse("the commit is already published");
    needPlan(event.payload.plan_id, event.payload.plan_hash, run.newestPlanHash);
    if (event.payload.cause === "task_changed" ? event.payload.task_hash !== run.task_hash || !hasChangedTask(run.resolved?.resolution) : run.state !== "checking")
      refuse("the cause does not agree with the state of the run");
    delete run.approved_plan_id;
    run.invalidated = true;
    run.counters = { ...run.counters, plan_revisions: run.counters.plan_revisions + 1 };
  } else if (is(event, "decision.requested")) {
    const { decision } = event.payload;
    if (run.pr_id !== undefined) refuse("the commit is already published");
    if (run.pending !== undefined || run.resolved !== undefined) refuse("a decision already waits");
    if (decision.from_state !== run.state || decision.run_id !== run.run_id) refuse("the decision is for a different state or run");
    if (run.resolved_decision_ids.has(decision.id)) refuse("the decision ID was used before");
    run.pending = decision;
    if (decision.kind === "question") run.counters = { ...run.counters, questions: run.counters.questions + 1 };
  } else if (is(event, "decision.resolved")) {
    const { pending } = run;
    const resolution = event.payload;
    if (run.state !== "awaiting_decision" || pending?.id !== resolution.decision_id || pending.kind !== resolution.kind)
      return refuse("it does not name the pending decision");
    if (resolution.kind === "question" && resolution.task !== undefined && resolution.task_hash !== undefined) {
      run.task = resolution.task;
      run.task_hash = resolution.task_hash;
    }
    if (resolution.kind === "verification" && resolution.result === "deny" && run.candidate_commit !== undefined)
      run.denied.set(run.candidate_commit, resolution.decision_id);
    run.resolved = { decision: pending, resolution };
    run.resolved_decision_ids = new Set([...run.resolved_decision_ids, pending.id]);
    delete run.pending;
  } else if (is(event, "candidate.created")) {
    // Not in `checking`: the results of the checks are for one commit (VER-4).
    if (run.state !== "running" && run.state !== "repairing") refuse("no candidate is possible in this state");
    run.candidate_commit = event.payload.candidate_sha;
    run.candidateIsNew = true;
  } else if (is(event, "check.result")) {
    const { check_id, candidate_sha, result, source } = event.payload;
    if (run.state !== "checking" || run.pr_id !== undefined) refuse("a check result is only possible in checking, before the publication");
    if (candidate_sha !== run.candidate_commit) refuse("the check result is for a different commit");
    if (run.checks.has(check_id)) refuse(`the check ${check_id} already has a result in this cycle`);
    if (source.type === "person" && run.denied.get(candidate_sha) !== source.decision_id) refuse("the person did not deny this commit with this decision");
    if (source.type === "proof" && run.task.criteria[source.criterion]?.proof.type !== source.proof_type) refuse("the task has no such proof");
    run.checks = new Map(run.checks).set(check_id, result);
  } else if (is(event, "evidence.added")) {
    const { evidence } = event.payload;
    if (evidence.run_id !== run.run_id || evidence.org_id !== run.org_id || evidence.team_id !== run.team_id) refuse("the evidence is for a different run");
    if (evidence.candidate_sha !== run.candidate_commit) refuse("the evidence is for a different commit");
  } else if (is(event, "review.comment")) {
    if (run.state !== "pr_open" || event.payload.pr_id !== run.pr_id) refuse("the comment is not for the open PR of this run");
  } else if (is(event, "publication.completed")) {
    if (run.state !== "checking") refuse("a publication is only possible in checking");
    if (run.pr_id !== undefined) refuse("a run publishes one time");
    const blocker = publicationBlocker(run);
    if (blocker !== undefined) refuse(blocker);
    if (event.payload.candidate_sha !== run.candidate_commit) refuse("the published commit is not the candidate commit");
    run.pr_id = event.payload.pr_id;
  } else if (is(event, "budget.reserved")) {
    if (run.reservationIds.has(event.payload.reservation_id)) refuse("the reservation ID was used before");
    run.reservationIds.add(event.payload.reservation_id);
    run.open_reservations = new Map(run.open_reservations).set(event.payload.reservation_id, fromStored(event.payload.amount_microusd));
  } else if (is(event, "budget.settled") || is(event, "budget.released")) {
    const { reservation_id } = event.payload;
    const reserved = run.open_reservations.get(reservation_id) ?? refuse("the reservation is not open");
    const amount = fromStored(event.payload.amount_microusd);
    const released = is(event, "budget.settled") ? fromStored(event.payload.released_microusd) : ZERO;
    // A cost above the reservation is possible only if the reservation was wrong. The log must still show it (GW-9).
    if (amount <= reserved ? addMoney(amount, released) !== reserved : released !== ZERO || is(event, "budget.released"))
      refuse("the amounts do not agree with the reservation");
    if (is(event, "budget.settled")) {
      if (!event.payload.certain) {
        if (amount !== reserved) refuse("an uncertain settlement is the full reservation");
        run.uncertain_settlements = new Map(run.uncertain_settlements).set(event.envelope.id, amount);
      }
      run.settled_cost = addMoney(run.settled_cost, amount);
    }
    const open = new Map(run.open_reservations);
    open.delete(reservation_id);
    run.open_reservations = open;
  } else if (is(event, "budget.reconciled")) {
    const { settled_event_id } = event.payload;
    const settled =
      run.uncertain_settlements.get(settled_event_id) ?? refuse("it does not name an uncertain settlement of this run that is still open");
    const difference = BigInt(event.payload.difference_microusd);
    if (settled + difference < 0n) refuse("the corrected cost is below zero");
    const uncertain = new Map(run.uncertain_settlements);
    uncertain.delete(settled_event_id);
    run.uncertain_settlements = uncertain;
    const size = fromStored((difference < 0n ? -difference : difference).toString());
    run.settled_cost = difference < 0n ? subtractMoney(run.settled_cost, size) : addMoney(run.settled_cost, size);
  } else if (is(event, "outcome")) {
    if (run.state !== "merged") refuse("only a merged run has an outcome");
  } else if (is(event, "run.finalized")) {
    if (event.payload.end_state !== run.state) refuse("the end state does not agree");
    if (run.open_reservations.size > 0) refuse("a reservation is open");
    if (event.payload.event_count !== event.envelope.seq - 1 || event.payload.digest !== digest())
      refuse("the digest does not agree with the events");
    run.finalized = true;
  }
  // The other types are records. They do not change the state.
}

function applyState(run: Draft, payload: Extract<RunEvent, { envelope: { type: "run.state" } }>["payload"], refuse: Refuse): void {
  if ("init" in payload) return refuse("a run is created one time");
  const { from, to, cause } = payload;
  if (from !== run.state) refuse(`the run is in ${run.state}, not in ${from}`);
  const result = transition({ state: from, tier: run.init.tier, origin: run.resolved?.decision.from_state }, cause);
  if (!result.ok) return refuse(result.reason);
  if (result.to !== to) refuse(`${cause} leads from ${from} to ${result.to}, not to ${to}`);

  if (cause === "prepared" && run.config === undefined) refuse("config.recorded is necessary before planning");
  if (cause === "prepared" && run.scans.get("start")?.clean !== true) refuse("a clean secret scan of the start commit is necessary before planning");
  if (cause === "plan_proposed" && !run.planIsNew) refuse("no plan was proposed");
  if (cause === "plan_approved" && run.planAnswer !== "approved") refuse("the plan is not approved");
  if (cause === "plan_refused" && run.planAnswer !== "refused") refuse("the plan is not refused");
  if (cause === "plan_revision_requested" && run.planAnswer !== "revision") refuse("no revision was requested");
  if (cause === "session_ended" && !run.candidateIsNew) refuse("the session has no candidate commit");
  if (cause === "checks_passed") {
    const blocker = publicationBlocker(run);
    if (blocker !== undefined) refuse(blocker);
    if (run.pr_id === undefined) refuse("publication.completed is necessary before pr_open");
  } else if (from === "checking" && run.pr_id !== undefined && !isEndState(to)) refuse("the commit is already published");
  if (cause === "checks_failed" && ![...run.checks.values()].includes("failed")) refuse("no check failed");
  if (cause === "decision_requested" && run.pending === undefined) refuse("there is no pending decision");
  if (from === "awaiting_decision" && (cause === "decision_resolved" || cause === "decision_expired" || cause === "approval_invalid")) {
    if (run.resolved === undefined) return refuse("the decision is not resolved");
    const expected = causeAfter(run.resolved.decision, run.resolved.resolution);
    if (cause !== expected) refuse(`the decision leads to ${expected}`);
    if (cause === "approval_invalid" && run.approved_plan_id !== undefined) refuse("plan.invalidated is necessary first");
  }
  if (from === "checking" && cause === "approval_invalid" && !run.invalidated) refuse("plan.invalidated is necessary first");
  if (cause === "checks_failed") run.counters = { ...run.counters, repair_cycles: run.counters.repair_cycles + 1 };

  if (cause === "session_ended") {
    run.checks = new Map();
    run.candidateIsNew = false;
  }
  if (cause === "plan_approved" || cause === "checks_failed") run.candidateIsNew = false;

  run.state = to;
  if (to === "awaiting_plan_approval") run.planIsNew = false;
  run.planAnswer = undefined;
  if (from === "awaiting_decision") run.resolved = undefined;
  if (isEndState(to)) delete run.pending;
}

/** For the PR (RUN-10). From the log only, with no clock: a repeated publication makes the same text. */
export interface PublicationHistory {
  readonly plans: readonly { plan_id: string; version: number; end: "open" | "approved" | "revision-requested" | "task-changed" | "path-outside-modules" }[];
  readonly repair_cycles: number;
  /** Until the last `check.result`. */
  readonly active_ms: number;
}

export function publicationHistory(events: readonly RunEvent[]): PublicationHistory {
  const plans = new Map<string, PublicationHistory["plans"][number]>();
  const end = (id: string, value: PublicationHistory["plans"][number]["end"]) => {
    const p = plans.get(id);
    if (p !== undefined) plans.set(id, { ...p, end: value });
  };
  let repair_cycles = 0;
  for (const event of events) {
    if (is(event, "plan.proposed")) {
      const { id, version } = event.payload.plan;
      plans.set(id, { plan_id: id, version, end: "open" });
    } else if (is(event, "plan.revision_requested")) end(event.payload.plan_id, "revision-requested");
    else if (is(event, "plan.approved")) end(event.payload.plan_id, "approved");
    else if (is(event, "plan.invalidated")) end(event.payload.plan_id, event.payload.cause === "task_changed" ? "task-changed" : "path-outside-modules");
    else if (is(event, "run.state") && "cause" in event.payload && event.payload.cause === "checks_failed") repair_cycles++;
  }
  const last = events.findLastIndex((e) => e.envelope.type === "check.result");
  const until = events.slice(0, last + 1);
  const time = until.at(-1)?.envelope.ts;
  return { plans: [...plans.values()], repair_cycles, active_ms: time === undefined ? 0 : activeMilliseconds(until, Date.parse(time)) };
}

/** A counter can grow to its limit, but not above it (POL-7). */
export function isWithinLimit(used: number, limit: number): boolean {
  return used < limit;
}

const ACTIVE: ReadonlySet<RunState> = new Set<RunState>(["preparing", "planning", "running", "checking", "repairing"]);

/** The time that counts for the time limit of a run: a wait for a person does not count (RUN-19). */
export function activeMilliseconds(events: readonly RunEvent[], now: number): number {
  let total = 0;
  let since: number | undefined;
  for (const { envelope, payload } of events) {
    if (envelope.type !== "run.state") continue;
    const time = Date.parse(envelope.ts);
    if (since !== undefined) total += Math.max(0, time - since);
    since = ACTIVE.has((payload as { to: RunState }).to) ? time : undefined;
  }
  return total + (since === undefined ? 0 : Math.max(0, now - since));
}
