import {
  type Cause, type Payload, type PendingDecision, type RunInit, type RunState, type Tier, TRANSITIONS, causeAfter, configHash, planHash,
  taskHash,
} from "../src/index.ts";
import { CHANGED_TASK, IDENTITY, POLICY, RunLog, SCANNER, TASK, at, commit, hash, makeDecision, makePlan, makePolicy, makeQuestion, makeVerification } from "./samples.ts";

type StatePayload = Extract<Payload<"run.state">, { from: unknown }>;

/**
 * Makes possible run histories, one step at a time. It writes the records that each transition needs.
 * It keeps its own state, so a test can compare this state with the state that the replay builds.
 */
export class RunDriver {
  readonly log: RunLog;
  readonly tier: Tier;
  readonly startCommit: string;
  state: RunState = "created";
  planVersion = 0;
  task = TASK;
  approved = false;
  origin: PendingDecision["from_state"] | undefined;
  /** The commit of the current session, and the decision of a person who denied it. */
  candidate = "";
  denied: string | undefined;
  #decisions = 0;

  constructor(init: Partial<RunInit> = {}, runId = "0042", orgId = "my-co") {
    this.log = new RunLog(runId, orgId).created(init);
    this.tier = init.tier ?? 1;
    this.startCommit = init.start_commit ?? init.target_commit ?? commit("target");
  }

  /** The causes that the table permits now. */
  causes(): Cause[] {
    return [...new Set(TRANSITIONS.filter((t) => t.from === this.state && (t.tier === undefined || t.tier === this.tier)).map((t) => t.cause))]
      .filter((c) => c !== "checks_passed" || this.denied === undefined);
  }

  #move(to: RunState, cause: Cause): this {
    const limit = cause === "limit_reached" ? { limit: "time" as const }
      : cause === "pr_merged" || cause === "pr_closed" ? { pr_end: { by: "me", by_kind: "person" as const, head_commit: this.candidate || commit("no-candidate") } }
      : {};
    this.log.add("run.state", { from: this.state, to, cause, ...limit } as StatePayload);
    this.state = to;
    return this;
  }

  #plan() {
    return makePlan(this.log.runId, this.planVersion, this.task);
  }

  step(cause: Cause): this {
    this.log.minute += 1;
    const { log } = this;
    const ref = () => ({ plan_id: this.#plan().id, plan_hash: planHash(this.#plan()) });
    const row = TRANSITIONS.find((t) => t.from === this.state && t.cause === cause && (t.tier === undefined || t.tier === this.tier));
    if (row === undefined) throw new Error(`${cause} is not possible in ${this.state}`);
    if (cause === "prepared") {
      const policy = this.tier === POLICY.tier ? POLICY : makePolicy({ tier: this.tier });
      const identity = { ...IDENTITY, policy_hash: policy.hash };
      log.add("policy.recorded", { policy });
      this.scan("start").log.add("config.recorded", { identity, config_hash: configHash(identity), assurance: { status: "not-calculated" } });
    }
    if (cause === "plan_proposed") {
      this.planVersion++;
      this.approved = false;
      log.add("plan.proposed", { plan: this.#plan(), plan_hash: planHash(this.#plan()) });
    }
    if (cause === "plan_approved") {
      this.approved = true;
      log.add("plan.approved", ref());
    }
    if (cause === "plan_refused") log.add("plan.refused", ref());
    if (cause === "plan_revision_requested") log.add("plan.revision_requested", { ...ref(), comment: "Add a test." });
    if (cause === "session_ended") {
      this.candidate = commit(`candidate-${log.events.length}`);
      this.denied = undefined;
      log.add("candidate.created", { candidate_sha: this.candidate, changed_paths: ["src/billing/total.ts"] });
    }
    if (cause === "checks_passed") {
      this.verified().check("passed", "tests");
      log.add("publication.completed", { pr_id: "17", branch: `agent/${log.runId}`, candidate_sha: this.candidate });
    }
    if (cause === "checks_failed") {
      if (this.denied === undefined) this.check("passed").check("failed", "tests");
      else
        log.add("check.result", {
          check_id: `decision-${this.denied}`, candidate_sha: this.candidate, result: "failed",
          source: { type: "person", decision_id: this.denied, reason: "The test does not show the bug." },
        });
    }
    if (this.state === "checking" && cause === "approval_invalid") {
      log.add("plan.invalidated", { ...ref(), cause: "path_outside_modules", paths: ["src/other.ts"] });
      this.approved = false;
    }
    if (cause === "decision_requested") return this.ask("permission");
    if (this.state === "awaiting_decision" && cause === "decision_resolved") return this.answer("answer");
    if (this.state === "awaiting_decision" && cause === "approval_invalid") return this.answer("task");
    if (this.state === "awaiting_decision" && cause === "decision_expired") return this.answer("expire");
    if (row.to === "origin") throw new Error("the driver has no rule for this cause");
    return this.#move(row.to, cause);
  }

  check(result: "passed" | "failed", check_id = "types"): this {
    this.log.add("check.result", {
      check_id, candidate_sha: this.candidate, result, source: { type: "check", end: "exited", exit_code: result === "passed" ? 0 : 1, duration_ms: 5, output_hash: hash(check_id) },
    });
    return this;
  }

  /** The proof of the only criterion of the sample tasks. */
  proof(result: "passed" | "failed" = "passed"): this {
    this.log.add("check.result", {
      check_id: "proof-0", candidate_sha: this.candidate, result,
      source: {
        type: "proof", criterion: 0, proof_type: "red-green", target_end: "assertion-failed",
        candidate_end: result === "passed" ? "passed" : "assertion-failed", output_hash: hash("proof"),
      },
    });
    return this;
  }

  scan(phase: "start" | "publication", result: "clean" | "error" = "clean"): this {
    this.log.add("secret.scan", { phase, commit_sha: phase === "start" ? this.startCommit : this.candidate, scanner: SCANNER, result, findings: [] });
    return this;
  }

  /** All that a publication needs, with one check. */
  verified(): this {
    return this.check("passed").proof().scan("publication");
  }

  #pending: PendingDecision | undefined;

  /** The kind of a question or verification follows from what the test does next. */
  ask(kind: PendingDecision["kind"], blocking = false): this {
    const id = `dec-${++this.#decisions}`;
    const from_state = this.state as PendingDecision["from_state"];
    const over = { id, from_state, requested_at: at(this.log.minute), expires_at: at(this.log.minute + 60) };
    this.#pending =
      kind === "permission" ? makeDecision(this.log.runId, over)
      : kind === "question" ? makeQuestion(this.log.runId, { ...over, blocking })
      : makeVerification(this.log.runId, { ...over, from_state: "checking" });
    this.origin = from_state;
    this.log.add("decision.requested", { decision: this.#pending });
    return this.#move("awaiting_decision", "decision_requested");
  }

  answer(how: "answer" | "deny" | "task" | "expire"): this {
    const decision = this.#pending;
    if (decision === undefined || this.origin === undefined) throw new Error("no decision waits");
    const decision_id = decision.id;
    if (how === "task") this.task = this.task === TASK ? CHANGED_TASK : TASK;
    const resolution: Payload<"decision.resolved"> =
      how === "expire" ? { decision_id, kind: decision.kind, result: "expired" }
      : decision.kind === "question"
        ? {
            decision_id, kind: "question", result: "answered", answer: "Round half up.",
            ...(how === "task" ? { task: this.task, task_hash: taskHash(this.task) } : {}),
          }
        : { decision_id, kind: decision.kind, result: how === "deny" ? "deny" : "allow" };
    this.log.add("decision.resolved", resolution);
    if (decision.kind === "verification" && how === "deny") this.denied = decision_id;
    const cause = causeAfter(decision, resolution);
    if (cause === "approval_invalid" && this.approved) {
      const plan = this.#planBeforeChange();
      this.log.add("plan.invalidated", { plan_id: plan.id, plan_hash: planHash(plan), cause: "task_changed", task_hash: taskHash(this.task) });
      this.approved = false;
    }
    this.#pending = undefined;
    return this.#move(cause === "decision_resolved" ? this.origin : cause === "approval_invalid" ? "planning" : "failed", cause);
  }

  #planBeforeChange() {
    return makePlan(this.log.runId, this.planVersion, this.task === TASK ? CHANGED_TASK : TASK);
  }

  steps(...causes: Cause[]): this {
    for (const c of causes) this.step(c);
    return this;
  }
}

const TO_RUNNING: Cause[] = ["started", "prepared", "plan_proposed", "plan_approved"];

/** One history for each state of a run. */
export const HISTORIES: Record<RunState, () => RunDriver> = {
  created: () => new RunDriver(),
  preparing: () => new RunDriver().steps("started"),
  planning: () => new RunDriver().steps("started", "prepared"),
  awaiting_plan_approval: () => new RunDriver().steps("started", "prepared", "plan_proposed"),
  running: () => new RunDriver().steps(...TO_RUNNING),
  awaiting_decision: () => new RunDriver().steps(...TO_RUNNING).ask("question"),
  checking: () => new RunDriver().steps(...TO_RUNNING, "session_ended"),
  repairing: () => new RunDriver().steps(...TO_RUNNING, "session_ended", "checks_failed"),
  pr_open: () => new RunDriver().steps(...TO_RUNNING, "session_ended", "checks_passed"),
  planned: () => new RunDriver({ tier: 0 }).steps(...TO_RUNNING),
  merged: () => new RunDriver().steps(...TO_RUNNING, "session_ended", "checks_passed", "pr_merged"),
  closed: () => new RunDriver().steps(...TO_RUNNING, "session_ended", "checks_passed", "pr_closed"),
  failed: () => new RunDriver().steps(...TO_RUNNING, "limit_reached"),
  cancelled: () => new RunDriver().steps(...TO_RUNNING, "stop_command"),
};
