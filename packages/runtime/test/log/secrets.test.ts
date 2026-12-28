import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Payload, type Sha256, configHash, manifestHash, planHash, policyHash, rebuildRun, taskHash } from "@harness/contracts";
import { ACTION, HISTORIES, POLICY, RunLog, START, TASK, at, commit, hash, makeInit, makePlan, makeQuestion } from "@harness/contracts/testing";
import { type Draft, withNewHashes } from "../../src/log/hashes.ts";
import { Redactor } from "../../src/log/redaction.ts";
import { openStorage } from "../../src/log/storage.ts";
import { EventLog, type NewEvent } from "../../src/log/writer.ts";
import { fastLog, newFile } from "./files.ts";
import { PAIRS } from "./pairs.ts";

// The parts are separate, so that a secret scan of this repository does not find them.
const TOKEN = ["ghp", "_", "Ab3".repeat(12)].join("");
const KNOWN = "run-key/äö 4711";
const text = `Use ${TOKEN} for the test, and ${KNOWN}.`;
const task = { ...TASK, goal: text };
const WHO = { team_id: "core", actor_id: "me" };
const move = (from: string, to: string, cause: string): NewEvent => ({ type: "run.state", payload: { from, to, cause } as Payload<"run.state"> });

describe("secrets in the log", () => {
  it("EVT-4 hides a secret in a task, a plan, a question, an error, and a field name, and the hashes agree", async () => {
    const file = newFile();
    const redactor = new Redactor();
    redactor.add(KNOWN);
    const storage = openStorage(file, redactor);
    const run = new EventLog({ storage, redactor, org_id: "my-co", now: () => START }).run("0042");
    const write = async (key: string, ...events: NewEvent[]) => {
      const r = await run.append(key, () => events);
      if (!r.ok) throw new Error(`${key}: ${JSON.stringify(r)}`);
      return r.run.snapshot;
    };

    const made = await run.create("start", { ...WHO, init: makeInit({ task, task_hash: taskHash(task) }) });
    if (!made.ok) throw new Error(made.reason);
    expect(made.run.snapshot.task.goal).toBe("Use [secret hidden] for the test, and [secret hidden].");
    expect(made.run.snapshot.task_hash).toBe(taskHash(made.run.snapshot.task));

    await write("begin", move("created", "preparing", "started"));
    await write("policy", { type: "policy.recorded", payload: { policy: POLICY } });
    await write("scan", { type: "secret.scan", payload: { phase: "start", commit_sha: commit("target"), scanner: { name: "s", version: "1", hash: hash("s") }, result: "clean", findings: [] } });
    const planning = await write("config", ...(PAIRS["config.recorded"]?.().events ?? []).map((e): NewEvent => {
      if (e.type !== "config.recorded") return e;
      const identity = { ...e.payload.identity, skills: { [`skill ${TOKEN}`]: hash("skill") } };
      return { ...e, payload: { ...e.payload, identity, config_hash: configHash(identity) } };
    }));
    expect(Object.keys(planning.config?.identity.skills ?? {})).toEqual(["skill [secret hidden]"]);
    expect(planning.config?.hash).toBe(planning.config && configHash(planning.config.identity));

    const plan = { ...makePlan("0042"), task_hash: planning.task_hash, summary: text };
    const waiting = await write("plan", { type: "plan.proposed", payload: { plan, plan_hash: planHash(plan) } }, move("planning", "awaiting_plan_approval", "plan_proposed"));
    const newest = waiting.plans[0] ?? plan;
    expect(newest.summary).not.toContain(TOKEN);
    // An approval names the plan of the log. The hash of the plan with the secret is not valid any more.
    const approve = (plan_hash: Sha256) =>
      run.append(`approve-${plan_hash}`, () => [{ type: "plan.approved", payload: { plan_id: plan.id, plan_hash } }, move("awaiting_plan_approval", "running", "plan_approved")]);
    expect(await approve(planHash(plan))).toMatchObject({ ok: false, reason: "not-possible" });
    expect(await approve(planHash(newest))).toMatchObject({ ok: true });
    await write("error", { type: "action.failed", payload: { action_digest: ACTION.digest, duration_ms: 1, error: text } });
    await write("ask", { type: "decision.requested", payload: { decision: makeQuestion("0042", { question: text, requested_at: at(0) }) } }, move("running", "awaiting_decision", "decision_requested"));

    expect(readdirSync(dirname(file))).toContain("log.db-wal");
    const bytes = () => Buffer.concat(readdirSync(dirname(file)).map((n) => readFileSync(join(dirname(file), n)))).toString("latin1");
    const absent = () => { for (const secret of [TOKEN, KNOWN]) expect(bytes().includes(Buffer.from(secret).toString("latin1"))).toBe(false); };
    expect(bytes()).toContain("[secret hidden]");
    absent();
    storage.close();
    absent();
  });

  it("EVT-4 RUN-24 stores a changed task with a secret, and the end of the approval names the task of the log", async () => {
    const { storage, log } = fastLog();
    await storage.append(HISTORIES.running().ask("question").log.events);
    const { snapshot } = (await log.run("0042").read()) ?? {};
    const plan = snapshot?.plans[0];
    if (snapshot?.pending === undefined || plan === undefined) throw new Error("the history changed");
    const answer = { decision_id: snapshot.pending.id, kind: "question" as const, result: "answered" as const, answer: text, task, task_hash: taskHash(task) };
    const r = await log.run("0042").append("answer", () => [
      { type: "decision.resolved", payload: answer },
      { type: "plan.invalidated", payload: { plan_id: plan.id, plan_hash: planHash(plan), cause: "task_changed", task_hash: taskHash(task) } },
      move("awaiting_decision", "planning", "approval_invalid"),
    ]);
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.run.snapshot.state).toBe("planning");
    expect(r.run.snapshot.task.goal).toBe("Use [secret hidden] for the test, and run-key/äö 4711.");
    expect(r.run.snapshot.task_hash).toBe(taskHash(r.run.snapshot.task));
    const stored = await storage.readRun("my-co", "0042");
    expect(JSON.stringify(stored)).not.toContain(TOKEN);
    expect(JSON.stringify(stored)).not.toContain(taskHash(task));
    expect(rebuildRun(stored)).toEqual(r.run.snapshot);

    // The next append is a different one. A caller that still uses its own task gets a refusal, and the task of the log is correct.
    const propose = (task_hash: Sha256) => {
      const next = { ...makePlan("0042", 2), task_hash };
      return log.run("0042").append(`plan-${task_hash}`, () => [{ type: "plan.proposed", payload: { plan: next, plan_hash: planHash(next) } }, move("planning", "awaiting_plan_approval", "plan_proposed")]);
    };
    expect(await propose(taskHash(task))).toMatchObject({ ok: false, reason: "not-possible" });
    expect(await propose(r.run.snapshot.task_hash)).toMatchObject({ ok: true });
  });

  it("EVT-4 EVT-11 a secret in the first manifest and in the policy: the configuration identity names the data of the log", async () => {
    const pair = PAIRS["config.recorded"]?.();
    const [config, first] = pair?.events ?? [];
    if (config?.type !== "config.recorded" || first?.type !== "context.delivered") throw new Error("the pair changed");
    const { storage, log } = fastLog();
    const run = log.run("0042");
    await storage.append(HISTORIES.preparing().log.events);
    const content = { ...POLICY, layers: [{ scope: "organization" as const, policy: { schema_version: 2 as const, tier: 1 as const, actions: { "shell.exec": { deny: [`curl ${TOKEN}`] } } } }] };
    const policy = { ...content, hash: policyHash(content) };
    const scan: NewEvent = { type: "secret.scan", payload: { phase: "start", commit_sha: commit("target"), scanner: { name: "s", version: "1", hash: hash("s") }, result: "clean", findings: [] } };
    const manifest = { ...first.payload.manifest, strategy: { ...first.payload.manifest.strategy, version: TOKEN } };
    const identity = { ...config.payload.identity, policy_hash: policy.hash, first_manifest_hash: manifestHash(manifest) };
    const r = await run.append("config", () => [
      { type: "policy.recorded", payload: { policy } }, scan,
      { ...config, payload: { ...config.payload, identity, config_hash: configHash(identity) } },
      { ...first, payload: { ...first.payload, manifest, manifest_hash: manifestHash(manifest) } },
      move("preparing", "planning", "prepared"),
    ]);
    if (!r.ok) throw new Error(JSON.stringify(r));
    const stored = r.run.snapshot;
    expect(stored.state).toBe("planning");
    expect(stored.policy?.hash).not.toBe(policy.hash);
    expect(stored.config?.identity.policy_hash).toBe(stored.policy?.hash);
    expect(stored.config?.hash).toBe(stored.config && configHash(stored.config.identity));
    const delivered = r.run.events.flatMap((e) => ("manifest" in e.payload ? [e.payload] : []))[0];
    expect(delivered?.manifest.strategy.version).toBe("[secret hidden]");
    expect(stored.config?.identity.first_manifest_hash).toBe(delivered?.manifest_hash);
    expect(JSON.stringify(await storage.readRun("my-co", "0042"))).not.toContain(TOKEN);

    // The replay does not examine the link between two manifests, so the writer does it.
    const deliver = (previous_manifest_hash: Sha256 | undefined) => {
      const next = { ...first.payload.manifest, previous_manifest_hash };
      return run.append(`next-${previous_manifest_hash ?? ""}`, () => [{ type: "context.delivered", payload: { reason: "revision", manifest: next, manifest_hash: manifestHash(next) } }]);
    };
    expect(await deliver(manifestHash(manifest))).toMatchObject({ ok: false, reason: "not-possible" });
    expect(await deliver(delivered?.manifest_hash)).toMatchObject({ ok: true });
  });

  it("EVT-4 corrects each reference to a plan, a policy, and a manifest of the same append", () => {
    // Each hash of the caller is `old`. The data has no secret now, so its hash is a different one.
    const old = { task: hash("old task"), plan: hash("old plan"), policy: hash("old policy"), first: hash("old first"), second: hash("old second") };
    const plan = { ...makePlan("0042", 1), task_hash: old.task };
    const ref = { plan_id: plan.id, plan_hash: old.plan };
    const item = { schema_version: 1 as const, phase: "planning" as const, base_sha: commit("target"), tokenizer: "t", token_count: "estimate" as const, strategy: { id: "s", version: "1", settings_hash: hash("s") }, optional_budget_tokens: 0, items: [] };
    const drafts: Draft[] = [
      { type: "action.decision", payload: { action: ACTION, decision: "allow", rule_id: "r", policy_hash: old.policy } },
      { type: "plan.proposed", payload: { plan, plan_hash: old.plan } },
      { type: "plan.approved", payload: ref }, { type: "plan.refused", payload: ref }, { type: "plan.revision_requested", payload: { ...ref, comment: old.plan } },
      { type: "plan.invalidated", payload: { ...ref, cause: "path_outside_modules", paths: ["a"] } },
      { type: "plan.invalidated", payload: { ...ref, cause: "task_changed", task_hash: old.task } },
      { type: "context.delivered", payload: { reason: "start", manifest: item, manifest_hash: old.first } },
      { type: "context.delivered", payload: { reason: "revision", manifest: { ...item, previous_manifest_hash: old.first }, manifest_hash: old.second } },
      { type: "policy.recorded", payload: { policy: { ...POLICY, hash: old.policy } } },
      { type: "run.state", payload: { to: "created", init: makeInit({ task_hash: old.task }) } },
    ];
    const newPlan = { ...plan, task_hash: taskHash(TASK) };
    const plan_hash = planHash(newPlan);
    const second = { ...item, previous_manifest_hash: manifestHash(item) };
    expect(withNewHashes(drafts).map((d) => d.payload)).toEqual([
      { action: ACTION, decision: "allow", rule_id: "r", policy_hash: POLICY.hash },
      { plan: newPlan, plan_hash },
      { ...ref, plan_hash }, { ...ref, plan_hash }, { ...ref, plan_hash, comment: old.plan },
      { ...ref, plan_hash, cause: "path_outside_modules", paths: ["a"] },
      { ...ref, plan_hash, cause: "task_changed", task_hash: taskHash(TASK) },
      { reason: "start", manifest: item, manifest_hash: manifestHash(item) },
      { reason: "revision", manifest: second, manifest_hash: manifestHash(second) },
      { policy: POLICY },
      { to: "created", init: makeInit({}) },
    ]);
  });

  it("EVT-4 changes a hash only where it is a reference, and not in a text", async () => {
    const { storage, log } = fastLog();
    await storage.append(HISTORIES.running().ask("question").log.events);
    const { snapshot } = (await log.run("0042").read()) ?? {};
    const plan = snapshot?.plans[0];
    if (snapshot?.pending === undefined || plan === undefined) throw new Error("the history changed");
    const answer = `The task was ${taskHash(task)}.`;
    const decision_id = snapshot.pending.id;
    const r = await log.run("0042").append("answer", () => [
      { type: "decision.resolved", payload: { decision_id, kind: "question", result: "answered", answer, task, task_hash: taskHash(task) } },
      { type: "plan.invalidated", payload: { plan_id: plan.id, plan_hash: planHash(plan), cause: "task_changed", task_hash: taskHash(task) } },
      move("awaiting_decision", "planning", "approval_invalid"),
    ]);
    expect(r).toMatchObject({ ok: true, first: { payload: { answer } } });
  });

  it("EVT-4 the storage refuses an event that went around the writer", async () => {
    const { storage } = fastLog();
    const log = new RunLog().created();
    const bad = log.make("action.failed", { action_digest: hash("a"), duration_ms: 1, error: text });
    expect(await storage.append([...log.events, bad])).toEqual({ ok: false, reason: "secret" });
    expect(await storage.readRun("my-co", "0042")).toEqual([]);
  });

  it("EVT-4 a message contains no secret, and a wrong hash of the caller stays an error", async () => {
    const run = fastLog().log.run("0042");
    expect(await run.create("start", { ...WHO, init: { ...makeInit(), task } })).toMatchObject({ ok: false, reason: "invalid" });
    await run.create("start", { ...WHO, init: makeInit() });
    const payload = { action_digest: hash("a"), duration_ms: 1, error: "x", [TOKEN]: 1 } as Payload<"action.failed">;
    const r = await run.append("a", () => [{ type: "action.failed", payload }]);
    expect(r).toMatchObject({ ok: false, reason: "invalid" });
    expect(JSON.stringify(r)).toContain("[secret hidden]");
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });
});
