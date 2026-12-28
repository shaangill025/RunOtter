import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Payload, type Sha256, configHash, planHash, taskHash } from "@harness/contracts";
import { ACTION, POLICY, RunLog, START, TASK, at, commit, hash, makeInit, makePlan, makeQuestion } from "@harness/contracts/testing";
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
