import { describe, expect, it } from "vitest";
import type { AppendResult, EvidencePort, HarnessEvent, SandboxPort, StoragePort } from "../../src/index.ts";
import {
  type ContractSuite, EventListStorage, FakeEvidenceStore, FakeSandbox, IndexedStorage, SUITE_ORGANIZATION, contextSuite, controlPlaneSuite, makeFakeContext, makeFakeControlPlane, makeFakePublication, makeFakeSecretScan, makeFakeVerification, publicationSuite, secretScanSuite, verificationSuite, budgetJournalSuite, engineSuite, makeFakeEngine, makeFakeGateway, makeFakeJournal, makeFakeSession, sessionSuite,
  evidenceSuite, gatewaySuite, gitHostSuite, identitySuite, makeFakeGitHost, makeFakeIdentity, runSuite, sandboxSuite,
  storageSuite,
} from "../../testing/index.ts";

function check<T>(name: string, suite: ContractSuite<T>, make: () => T): void {
  describe(`contract suite ${suite.port}: ${name}`, () => {
    it.each(suite.cases.map((c) => [c.name, c] as const))("%s", async (_n, c) => {
      await c.run(make());
    });
  });
}

check<StoragePort>("event list", storageSuite, () => new EventListStorage());
check<StoragePort>("indexed text", storageSuite, () => new IndexedStorage());
check<SandboxPort>("fake", sandboxSuite, () => new FakeSandbox());
check<EvidencePort>("fake", evidenceSuite, () => new FakeEvidenceStore());
check("fake", gitHostSuite, () => makeFakeGitHost());
check("fake", identitySuite, makeFakeIdentity);
check("fake", gatewaySuite, makeFakeGateway);
check("fake", budgetJournalSuite, makeFakeJournal);
check("fake", sessionSuite, makeFakeSession);
check("fake", controlPlaneSuite, () => makeFakeControlPlane(SUITE_ORGANIZATION));
check("fake", secretScanSuite, makeFakeSecretScan);
check("fake", contextSuite, makeFakeContext);
check("fake", verificationSuite, makeFakeVerification);
check("fake", publicationSuite, makeFakePublication);
check("fake", engineSuite, makeFakeEngine);

describe("the contract test runner", () => {
  it("gives the same results for the two storage implementations", async () => {
    const first = await runSuite<StoragePort>(storageSuite, () => new EventListStorage());
    const second = await runSuite<StoragePort>(storageSuite, () => new IndexedStorage());
    expect(first).toEqual(second);
    expect(first.every((r) => r.passed)).toBe(true);
    expect(first).toHaveLength(storageSuite.cases.length);
  });

  /** Each storage has one defect. The suite must find it. */
  const defects: [string, () => StoragePort][] = [
    ["accepts each append", () => {
      const s = new EventListStorage();
      return with_(s, { append: async (e) => { await s.append(e); return { ok: true, repeated: false }; } });
    }],
    ["stores nothing", () => with_(new EventListStorage(), { append: () => Promise.resolve({ ok: true, repeated: false }) })],
    ["ignores the organization in a read", () => {
      const s = new EventListStorage();
      return with_(s, { readRun: async (o, r) => [...(await s.readRun(o, r)), ...(await s.readRun(o === "my-co" ? "other-co" : "my-co", r))] });
    }],
    ["appends one event at a time", () => {
      const s = new EventListStorage();
      return with_(s, { append: async (events) => {
        let result: AppendResult = { ok: true, repeated: false };
        for (const e of events) { result = await s.append([e]); if (!result.ok) return result; }
        return result;
      } });
    }],
    ["gives the internal objects to the caller", () => {
      const kept: HarnessEvent[] = [];
      const s = new EventListStorage();
      return with_(s, {
        append: async (e) => { const r = await s.append(e); if (r.ok && !r.repeated) kept.push(...e); return r; },
        readRun: (o, r) => Promise.resolve(kept.filter((e) => e.envelope.org_id === o && e.envelope.scope === "run" && e.envelope.run_id === r)),
      });
    }],
    ["shows the events of all teams", () => {
      const s = new EventListStorage();
      return with_(s, { readShared: async (o) => [...(await s.readShared(o, "core")), ...(await s.readShared(o, "web"))] });
    }],
  ];
  function with_(s: StoragePort, over: Partial<StoragePort>): StoragePort {
    return {
      append: (e) => s.append(e), readRun: (o, r) => s.readRun(o, r), listRuns: (o) => s.listRuns(o), readShared: (o, t) => s.readShared(o, t), ...over,
    };
  }
  it.each(defects)("finds a storage that %s", async (_n, make) => {
    const failed = (await runSuite(storageSuite, make)).filter((r) => !r.passed);
    expect(failed.length).toBeGreaterThan(0);
    expect(failed[0]?.error).toBeTruthy();
  });
});
