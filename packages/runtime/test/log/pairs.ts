import type { Payload, RunEvent } from "@harness/contracts";
import { configHash, manifestHash, rebuildRun } from "@harness/contracts";
import { type RunDriver, HISTORIES } from "@harness/contracts/testing";
import type { NewEvent } from "../../src/log/writer.ts";

const change = (from: string, to: string, cause: string, more: object = {}): NewEvent => ({ type: "run.state", payload: { from, to, cause, ...more } as Payload<"run.state"> });

/** One pair: the history before it, and its events. They come from the driver, so the replay accepts them. */
export interface Pair {
  readonly before: readonly RunEvent[];
  readonly events: readonly NewEvent[];
}
const drafts = (events: readonly RunEvent[]): NewEvent[] =>
  events.map((e) => (e.envelope.type === "run.finalized" ? { type: "run.finalized" } : ({ type: e.envelope.type, payload: e.payload } as NewEvent)));

/** The events that `next` adds, from the last `skip` on. */
function step(driver: RunDriver, next: (d: RunDriver) => unknown, skip = 0): Pair {
  const n = driver.log.events.length;
  next(driver);
  return { before: driver.log.events.slice(0, n + skip), events: drafts(driver.log.events.slice(n + skip)) };
}
const ended = (phase: "running" | "repairing"): NewEvent => ({ type: "engine.session", payload: { event: "ended", phase, session_id: "s", result: "completed" } });

/** The first manifest belongs to the append of `config.recorded` (EVT-11). The driver does not make it. */
function prepared(): Pair {
  const { before, events } = step(HISTORIES.preparing(), (d) => d.step("prepared"), 2);
  const [config, ...rest] = events;
  if (config?.type !== "config.recorded") throw new Error("the driver changed its order");
  const manifest = { schema_version: 1 as const, phase: "planning" as const, base_sha: config.payload.identity.repository_commit, tokenizer: "t", token_count: "estimate" as const,
    strategy: { ...config.payload.identity.context_strategy, settings_hash: config.payload.identity.prompt_hash }, optional_budget_tokens: 0, items: [] };
  const identity = { ...config.payload.identity, first_manifest_hash: manifestHash(manifest) };
  return { before, events: [
    { type: "config.recorded", payload: { ...config.payload, identity, config_hash: configHash(identity) } },
    { type: "context.delivered", payload: { reason: "start", manifest, manifest_hash: manifestHash(manifest) } }, ...rest,
  ] };
}

function denial(): Pair {
  const { before, events } = step(HISTORIES.checking().ask("verification"), (d) => d.answer("deny"));
  const candidate_sha = rebuildRun(before).candidate_commit ?? "";
  const decision = events[0];
  if (decision?.type !== "decision.resolved") throw new Error("the driver changed its order");
  const { decision_id } = decision.payload;
  return { before, events: [...events, { type: "check.result", payload: {
    check_id: `decision-${decision_id}`, candidate_sha, result: "failed", source: { type: "person", decision_id, reason: "The test does not show the bug." } } }] };
}

function outsidePlan(): Pair {
  return step(HISTORIES.checking(), (d) => d.step("approval_invalid"));
}
function session(from: "running" | "repairing"): Pair {
  const { before, events } = step(HISTORIES[from](), (d) => d.step("session_ended"));
  return { before, events: [ended(from), ...events] };
}
function published(): Pair {
  const d = HISTORIES.checking().verified();
  const n = d.log.events.length;
  const candidate_sha = rebuildRun(d.log.events).candidate_commit ?? "";
  return { before: d.log.events.slice(0, n), events: [
    { type: "publication.completed", payload: { pr_id: "17", branch: "agent/0042", candidate_sha } }, change("checking", "pr_open", "checks_passed")] };
}
function end(cause: "pr_merged" | "pr_closed"): Pair {
  return step(HISTORIES.pr_open(), (d) => { d.step(cause).log.finalize(); });
}

/** Each row of the table “Events that need one append” in plan-shared.md. */
export const PAIRS: Readonly<Record<string, () => Pair>> = {
  "config.recorded": prepared,
  "plan.proposed": () => step(HISTORIES.planning(), (d) => d.step("plan_proposed")),
  "plan.approved": () => step(HISTORIES.awaiting_plan_approval(), (d) => d.step("plan_approved")),
  "plan.refused": () => step(HISTORIES.awaiting_plan_approval(), (d) => d.step("plan_refused")),
  "plan.revision_requested": () => step(HISTORIES.awaiting_plan_approval(), (d) => d.step("plan_revision_requested")),
  "decision.requested": () => step(HISTORIES.running(), (d) => d.ask("permission")),
  "decision.resolved": () => step(HISTORIES.running().ask("permission"), (d) => d.answer("answer")),
  "decision.resolved with a changed task": () => step(HISTORIES.running().ask("question"), (d) => d.answer("task")),
  "decision.resolved with a denied verification": denial,
  "plan.invalidated": outsidePlan,
  "engine.session in running": () => session("running"),
  "engine.session in repairing": () => session("repairing"),
  "publication.completed": published,
  "the end of a merged PR": () => end("pr_merged"),
  "the end of a closed PR": () => end("pr_closed"),
};
