import {
  type Action, type ConfigIdentity, type ContextManifest, type EventType, type EvidenceItem, type Payload,
  type PendingDecision, type Plan, type PolicySnapshot, type PolicySnapshotContent, type RunEvent, type RunIdentity, type RunInit, type Sha256, type Task, type VerifyReport,
  actionDigest, configHash, hashData, isRunEvent, manifestHash, planHash, policyHash, recordDigest, taskHash, zEvent,
} from "../src/index.ts";

/** Valid data for tests. Each value is synthetic. */
export const hash = (name: string): Sha256 => hashData({ sample: name });
export const commit = (name: string): string => hash(name).slice(7, 47);
export const START = Date.parse("2027-01-04T09:00:00Z");
export const at = (minutes: number): string => new Date(START + minutes * 60_000).toISOString();

export const TASK: Task = {
  schema_version: 1,
  goal: "The invoice total uses the tax rate of the customer.",
  category: "bug repair",
  criteria: [{ text: "The total is correct for a customer with a 5% tax rate.", proof: { type: "red-green", test: "tests/invoice-total.spec.ts" } }],
};
export const CHANGED_TASK: Task = { ...TASK, goal: "The invoice total and the invoice view use the tax rate of the customer." };

export const makePlan = (runId: string, version = 1, task: Task = TASK): Plan => ({
  schema_version: 1,
  id: `${runId}-p${version}`,
  run_id: runId,
  version,
  task_hash: taskHash(task),
  summary: "Read the tax rate from the customer profile.",
  steps: ["Add a failing test.", "Use the tax rate of the customer."],
  modules: [{ name: "billing", paths: ["src/billing/**", "tests/invoice-total.spec.ts"] }],
  assumptions: ["The customer profile contains the tax rate."],
  non_goals: ["The layout of the invoice does not change."],
});

export const MANIFEST: ContextManifest = {
  schema_version: 1,
  phase: "planning",
  base_sha: commit("target"),
  strategy: { id: "static", version: "1", settings_hash: hash("settings") },
  tokenizer: "sample-tokenizer-1",
  token_count: "estimate",
  optional_budget_tokens: 14_000,
  items: [{
    source: "AGENTS.md", revision: commit("target"), source_hash: hash("agents"), content_hash: hash("agents"),
    reason: "repository-rules", tokens: 120,
  }],
};

export const makePolicy = (over: Partial<PolicySnapshotContent> = {}): PolicySnapshot => {
  const content: PolicySnapshotContent = {
    schema_version: 1, tier: 1, minimum_assurance: "A2", engines: ["own-loop"], models: ["default"],
    limits: {
      steps: 60, cost_microusd: "5000000", active_minutes: 30, tool_seconds: 120, repair_cycles: 3, plan_revisions: 2, questions: 3,
      child_depth: 3, person_day_microusd: "20000000", open_agent_prs: 5,
    },
    waits: { decision_minutes: 60, question_minutes: 60 },
    keep_days: 90,
    sandbox: { image: `sandbox@${hash("image")}`, cpus: 2, memory_mb: 2048, processes: 128, disk_mb: 4096 },
    network: { hosts: ["registry.npmjs.org"], check_hosts: [] },
    server_tools: [],
    layers: [{ scope: "organization", policy: { schema_version: 2, tier: 1 } }],
    ...over,
  };
  return { ...content, hash: policyHash(content) };
};
export const POLICY = makePolicy();
export const SCANNER = { name: "sample-scanner", version: "1.0.0", hash: hash("scanner") };

export const IDENTITY: ConfigIdentity = {
  schema_version: 1,
  engine: { id: "own-loop", version: "1.0.0", adapter_version: "1.0.0" },
  model: { snapshot: "exact", id: "model-2026-12-01" },
  prompt_hash: hash("prompt"),
  first_manifest_hash: manifestHash(MANIFEST),
  context_strategy: { id: "static", version: "1" },
  skills: {},
  tools: { bash: "1", edit: "1" },
  policy_hash: POLICY.hash,
  budget: { steps: 60, cost_microusd: "5000000", minutes: 30, tool_seconds: 120, repair_cycles: 3, plan_revisions: 2, questions: 3 },
  sandbox_image_digest: hash("image"),
  verifier_version: "1",
  repository_commit: commit("target"),
};
export const CONFIG_HASH = configHash(IDENTITY);

export const makeInit = (over: Partial<RunInit> = {}): RunInit => ({
  repository: "my-co/billing",
  task: TASK,
  task_hash: taskHash(TASK),
  engine: "own-loop",
  tier: 1,
  workflow: "single",
  target_commit: commit("target"),
  start_commit: over.target_commit ?? commit("target"),
  ...over,
});

export const makeRunIdentity = (over: Partial<RunIdentity> = {}): RunIdentity => ({
  org_id: "my-co", team_id: "core", actor_id: "me", agent_id: "agent-own-loop", run_id: "0042", repository: "billing",
  target_commit: commit("target"), start_commit: commit("target"), ...over,
});

export const ACTION: Action = {
  kind: "git.push", class: "write", target: "main", digest: actionDigest("git.push", "main", { branch: "main" }),
};
export const READ_ACTION: Action = {
  kind: "fs.read", class: "read", target: "src/billing/total.ts",
  resolution: { status: "resolved", location: "worktree", path: "src/billing/total.ts" },
  digest: actionDigest("fs.read", "src/billing/total.ts", {}),
};

export const makeDecision = (runId: string, over: Partial<Extract<PendingDecision, { kind: "permission" }>> = {}): PendingDecision => ({
  id: "dec-1", run_id: runId, actor_id: "me", kind: "permission", from_state: "running",
  requested_at: at(0), expires_at: at(60), action_digest: ACTION.digest, rule_id: "repo.git.push.ask", ...over,
});
export const makeQuestion = (runId: string, over: Partial<Extract<PendingDecision, { kind: "question" }>> = {}): PendingDecision => ({
  id: "dec-1", run_id: runId, actor_id: "me", kind: "question", from_state: "running",
  requested_at: at(0), expires_at: at(60), question: "Which rounding rule applies?", blocking: false, ...over,
});
export const makeVerification = (runId: string, over: Partial<Extract<PendingDecision, { kind: "verification" }>> = {}): PendingDecision => ({
  id: "dec-1", run_id: runId, actor_id: "me", kind: "verification", from_state: "checking",
  requested_at: at(0), expires_at: at(60), cause: "test-removed", paths: ["tests/old.spec.ts"], ...over,
});

export const makeEvidence = (runId: string, over: Partial<EvidenceItem> = {}): EvidenceItem => ({
  schema_version: 1, id: "ev-1", org_id: "my-co", scope: "run", team_id: "core", run_id: runId,
  candidate_sha: commit("candidate"), content_hash: hash("report"), size_bytes: 10, media_type: "text/plain",
  origin: "candidate", environment: "container", criterion: 0, created_at: at(1), ...over,
});

/** Makes the events of one run in the correct order: it gives the sequence numbers, times, and hashes. */
export class RunLog {
  readonly events: RunEvent[] = [];
  readonly runId: string;
  readonly orgId: string;
  #configHash: Sha256 | undefined;
  minute = 0;

  constructor(runId = "0042", orgId = "my-co") {
    this.runId = runId;
    this.orgId = orgId;
  }

  /** The next event, before it is in the log. */
  make<T extends EventType>(type: T, payload: Payload<T>, envelope: Record<string, unknown> = {}): RunEvent {
    const configHashNow = type === "config.recorded" ? (payload as Payload<"config.recorded">).config_hash : this.#configHash;
    const event = zEvent.parse({
      envelope: {
        id: `evt-${this.runId}-${this.events.length + 1}`,
        schema_version: 1,
        seq: this.events.length + 1,
        ts: at(this.minute),
        type,
        org_id: this.orgId,
        scope: "run",
        team_id: "core",
        actor_id: "me",
        run_id: this.runId,
        ...(configHashNow === undefined ? {} : { config_hash: configHashNow }),
        ...envelope,
      },
      payload,
    });
    if (!isRunEvent(event)) throw new Error("the sample is not a run event");
    return event;
  }

  add<T extends EventType>(type: T, payload: Payload<T>, envelope: Record<string, unknown> = {}): this {
    const event = this.make(type, payload, envelope);
    if (type === "config.recorded") this.#configHash = (payload as Payload<"config.recorded">).config_hash;
    this.events.push(event);
    return this;
  }

  created(over: Partial<RunInit> = {}): this {
    return this.add("run.state", { to: "created", init: makeInit(over) });
  }

  finalize(): this {
    const last = this.events.findLast((e) => e.envelope.type === "run.state")?.payload as Payload<"run.state">;
    return this.add("run.finalized", {
      end_state: last.to as Payload<"run.finalized">["end_state"],
      digest: recordDigest(this.events),
      event_count: this.events.length,
    });
  }
}

const ref = { plan_id: "0042-p1", plan_hash: planHash(makePlan("0042")) };

/** One valid payload for each event type. */
export const PAYLOAD_SAMPLES: { [T in EventType]: Payload<T> } = {
  "run.state": { to: "created", init: makeInit() },
  "policy.recorded": { policy: POLICY },
  "secret.scan": {
    phase: "start", commit_sha: commit("target"), scanner: SCANNER, result: "clean",
    findings: [{ rule: "generic-api-key", path: "tests/keys.ts", line: 3, fingerprint: "tests/keys.ts:generic-api-key:3", permitted: true }],
  },
  "config.recorded": { identity: IDENTITY, config_hash: CONFIG_HASH, assurance: { status: "not-calculated" } },
  "plan.proposed": { plan: makePlan("0042"), plan_hash: ref.plan_hash },
  "plan.revision_requested": { ...ref, comment: "Add a test for a rate of 0%." },
  "plan.approved": ref,
  "plan.refused": ref,
  "plan.invalidated": { ...ref, cause: "path_outside_modules", paths: ["src/customer/profile.ts"] },
  "context.delivered": { reason: "start", manifest: MANIFEST, manifest_hash: manifestHash(MANIFEST) },
  "engine.session": { event: "started", phase: "planning", session_id: "session-1" },
  "action.requested": { action: READ_ACTION },
  "action.decision": { action: ACTION, decision: "deny", rule_id: "repo.git.push.deny.main", policy_hash: POLICY.hash },
  "action.completed": { action_digest: READ_ACTION.digest, duration_ms: 3 },
  "action.failed": { action_digest: READ_ACTION.digest, duration_ms: 3, error: "not found" },
  "decision.requested": { decision: makeDecision("0042") },
  "decision.resolved": { decision_id: "dec-1", kind: "permission", result: "allow" },
  "model.call": { call_id: "call-1", reservation_id: "res-1", model_alias: "default", result: "completed",
    usage: { fresh: 10, "cache-write": 0, "cache-read": 0, output: 5 }, price_list_version: "2027-01", max_input_tokens: 20, max_output_tokens: 10,
  },
  "budget.reserved": { reservation_id: "res-1", call_id: "call-1", amount_microusd: "1000", price_list_version: "2027-01" },
  "budget.settled": { reservation_id: "res-1", amount_microusd: "400", released_microusd: "600", certain: true, price_list_version: "2027-01" },
  "budget.released": { reservation_id: "res-1", amount_microusd: "1000" },
  "budget.reconciled": { settled_event_id: "evt-1", difference_microusd: "-100", price_list_version: "2027-01" },
  "candidate.created": { candidate_sha: commit("candidate"), changed_paths: ["src/billing/total.ts"] },
  "check.result": { check_id: "types", candidate_sha: commit("candidate"), result: "passed", source: { type: "check", end: "exited", exit_code: 0, duration_ms: 5, output_hash: hash("out") } },
  "evidence.added": { evidence: makeEvidence("0042") },
  "publication.completed": { pr_id: "17", branch: "agent/0042", candidate_sha: commit("candidate") },
  "review.comment": { comment_id: "c-1", pr_id: "17", author: "me", author_id: "1001", author_kind: "person", updated_at: at(30), text: "Use the shared helper." },
  "revocation.added": { revocation_id: "rev-1", effect: { type: "remove-model", model: "default" } },
  outcome: { outcome: "revert" },
  "run.finalized": { end_state: "merged", digest: hash("digest"), event_count: 40 },
};

/** A verification that passed, with one check on the host. */
export const makeVerifyReport = (over: Partial<VerifyReport> = {}): VerifyReport => ({
  schema_version: 1,
  run_id: "verify-0123456789ab-20270104T090000000Z",
  commit: commit("candidate"),
  diff_base: commit("base"),
  rules_commit: commit("rules"),
  base_source: "the option --target",
  checks_source: "rules-commit",
  changed_paths: [{ path: "src/a.ts", change: "changed" }],
  conditions: [],
  execution: { environment: "host", basis: "fixture", path: ["/usr/bin", "/bin"], variables: ["PATH", "HOME", "TMPDIR"] },
  commands: [{ id: "types", type: "check", run: ["pnpm", "typecheck"], status: "passed", expected_exit: 0, exit: 0, duration_ms: 5, evidence: ["ev-1"] }],
  evidence: [{ id: "ev-1", origin: "candidate", environment: "host" }],
  limits: ["The network was on."],
  result: "passed",
  exit_code: 0,
  started_at: at(0),
  finished_at: at(1),
  ...over,
});
