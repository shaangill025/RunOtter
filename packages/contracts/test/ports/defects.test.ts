import { describe, expect, it } from "vitest";
import type { SandboxPort } from "../../src/index.ts";
import {
  type ContractSuite, FakeSandbox, SUITE_ORGANIZATION, budgetJournalSuite, contextSuite, controlPlaneSuite, engineSuite, gatewaySuite,
  makeFakeContext, makeFakeControlPlane, makeFakeEngine, makeFakeGateway, makeFakeJournal, makeFakePublication, makeFakeSecretScan, makeFakeSession,
  makeFakeVerification, publicationSuite, runSuite, sandboxSuite, secretScanSuite, sessionSuite, verificationSuite,
} from "../../testing/index.ts";

/** The same port, but with these operations. The other operations get the correct receiver. */
function with_<T extends object>(port: T, over: Partial<T>): T {
  return new Proxy(port, {
    get: (target, key) => {
      if (Object.hasOwn(over, key)) return Reflect.get(over, key) as unknown;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
}

/** The names of the requirements whose cases failed. */
async function failures<T>(suite: ContractSuite<T>, make: () => T): Promise<string> {
  return (await runSuite(suite, make)).filter((r) => !r.passed).map((r) => r.name).join("\n");
}
const defect = <T>(name: string, suite: ContractSuite<T>, make: () => T, finds: string) =>
  [`${suite.port}: ${name}`, () => failures(suite, make), finds] as const;

const sandbox = (over: (s: FakeSandbox) => Partial<SandboxPort>) => (): SandboxPort => { const s = new FakeSandbox(); return with_<SandboxPort>(s, over(s)); };

/** Each implementation has one defect. The suite must find it, in a case of the named requirement. */
const DEFECTS = [
  defect("gives files before the stop", sandboxSuite, sandbox((s) => ({ copyOut: async (id, signal) => { await s.stop(id); return s.copyOut(id, signal); } })), "SBX-10"),
  defect("makes the network larger", sandboxSuite, sandbox(() => ({ setNetwork: () => Promise.resolve({ ok: true }) })), "SBX-3"),
  defect("hides the masked paths", sandboxSuite, sandbox((s) => ({ copyOut: async (id, signal) => { const r = await s.copyOut(id, signal); return r.ok ? { ...r, masked_paths: [] } : r; } })), "POL-22"),
  defect("ignores the time limit", sandboxSuite, sandbox((s) => ({ exec: async (id, r, signal) => { const x = await s.exec(id, r, signal); return x.ok && x.result.end === "timed-out" ? { ok: true, result: { ...x.result, end: "exited", exit_code: 0 } } : x; } })), "SBX-4"),
  defect("writes nothing to the log", gatewaySuite, () => { const s = makeFakeGateway(); return { ...s, journal: with_(s.journal, { read: () => Promise.resolve([]) }) }; }, "GW-10"),
  defect("sends after a different process ended the reservation", gatewaySuite, () => { const s = makeFakeGateway(); return { ...s, gateway: with_(s.gateway, { beginSend: () => Promise.resolve(true) }) }; }, "RUN-13"),
  defect("ignores a revocation", gatewaySuite, () => { const s = makeFakeGateway(); return { ...s, gateway: with_(s.gateway, { revoke: () => Promise.resolve() }) }; }, "POL-17"),
  defect("accepts a reservation after the end", budgetJournalSuite, () => ({ ...makeFakeJournal(), endRun: () => Promise.resolve() }), "RUN-13"),
  defect("ignores the phase", sessionSuite, () => { const s = makeFakeSession(); return { ...s, environment: with_(s.environment, { open: (i, signal) => s.environment.open({ ...i, phase: "running" }, signal) }) }; }, "RUN-3"),
  defect("ignores the permitted findings", sessionSuite, () => { const s = makeFakeSession(); return { ...s, environment: with_(s.environment, { open: (i, signal) => s.environment.open({ ...i, permitted_findings: [] }, signal) }) }; }, "POL-22"),
  defect("ignores the run of an agent token", controlPlaneSuite, () => { const s = makeFakeControlPlane(SUITE_ORGANIZATION); return { ...s, client: with_(s.client, { decide: (t, i) => s.client.decide(t, { ...i, run_id: "0042" }) }) }; }, "SEC-2"),
  defect("ignores the phase", controlPlaneSuite, () => { const s = makeFakeControlPlane(SUITE_ORGANIZATION); return { ...s, client: with_(s.client, { decide: (t, i) => s.client.decide(t, { ...i, phase: "running" }) }) }; }, "RUN-3"),
  defect("ignores a revocation", controlPlaneSuite, () => { const s = makeFakeControlPlane(SUITE_ORGANIZATION); return { ...s, client: with_(s.client, { decide: (t, i) => s.client.decide(t, { ...i, revocations: [] }) }) }; }, "POL-17"),
  defect("ignores the waiver", controlPlaneSuite, () => makeFakeControlPlane({ ...SUITE_ORGANIZATION, exceptions: [] }), "ORG-6"),
  defect("states that an error is clean", secretScanSuite, () => { const s = makeFakeSecretScan(); return { ...s, scanner: with_(s.scanner, { scan: async (i, signal) => { const r = await s.scanner.scan(i, signal); return r.result === "error" ? { ...r, result: "clean" } : r; } }) }; }, "SEC-6"),
  defect("forgets the earlier manifest", contextSuite, () => { const s = makeFakeContext(); return { ...s, context: with_(s.context, { build: (i, signal) => s.context.build({ ...i, events: [] }, signal) }) }; }, "CTX-2"),
  defect("executes each check again", verificationSuite, () => { const s = makeFakeVerification(); return { ...s, port: with_(s.port, { verify: (i, record, signal) => s.port.verify({ ...i, done: new Set() }, record, signal) }) }; }, "RUN-36"),
  defect("does not wait for the record", verificationSuite, () => { const s = makeFakeVerification(); return { ...s, port: with_(s.port, { verify: (i, record, signal) => s.port.verify(i, (r, e) => { record(r, e).catch(() => undefined); return Promise.resolve(); }, signal) }) }; }, "EVT-8"),
  defect("overwrites a branch", publicationSuite, () => { const s = makeFakePublication(); return { ...s, port: with_(s.port, { publish: async (i, signal) => { await s.moveBranch(i.branch, i.candidate_sha); return s.port.publish(i, signal); } }) }; }, "GIT-2"),
  defect("does not ask the gate", engineSuite, () => { const s = makeFakeEngine(); return { engine: (task) => { const e = s.engine(task); return with_(e, { prepare: (c) => e.prepare({ ...c, gate: () => Promise.resolve({ decision: "allow", rule_id: "none" }) }) }); } }; }, "ASR-5"),
  defect("ignores a stop", engineSuite, () => {
    const s = makeFakeEngine();
    return { engine: (task) => { const e = s.engine(task); return with_(e, { start: (p, d) => {
      const x = e.start(p, d);
      return { stop: (r) => x.stop(r), events: (async function* () { for await (const v of x.events) yield v.type === "result" ? { type: "result" as const, result: "completed" as const } : v; })() };
    } }); } };
  }, "RUN-13"),
];

describe("a contract suite finds a defect", () => {
  it.each(DEFECTS)("%s", async (_name, run, finds) => {
    expect(await run()).toContain(finds);
  });
  it("the wrapper with no defect passes, so each result above comes from its defect", async () => {
    expect(await failures<SandboxPort>(sandboxSuite, sandbox(() => ({})))).toBe("");
  });
});
