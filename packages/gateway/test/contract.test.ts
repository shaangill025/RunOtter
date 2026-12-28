import { type GatewayNotice, type GatewayPort, microUsd } from "@harness/contracts";
import { FakeBudgetJournal, type GatewaySubject, START, gatewaySuite, makeAccess, makeGatewayConfig, runSuite } from "@harness/contracts/testing";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { LocalGateway } from "../src/index.ts";
import { doNotWaitForDisk } from "./tools/disk.ts";
import { guardNetwork } from "./tools/guard.ts";
import { disagreements, temporaryFolder } from "./tools/setup.ts";

doNotWaitForDisk();
guardNetwork();

/** The real gateway with its ledger in a file. Each process is a new gateway with the same file. */
function subject(): GatewaySubject & { ledger_file: string } {
  const ledger_file = join(temporaryFolder(), "budget.db");
  const journal = new FakeBudgetJournal();
  const notices: GatewayNotice[] = [];
  let now = START;
  let before: (() => Promise<void>) | undefined;
  const append: FakeBudgetJournal["append"] = async (...args) => {
    const f = before;
    before = undefined;
    await f?.();
    return journal.append(...args);
  };
  const config = { ...makeGatewayConfig({ read: (id) => journal.read(id), append }, () => now), notify: (n: GatewayNotice) => { notices.push(n); } };
  const start = () => new LocalGateway(config, { ledger_file, credential: () => { throw new Error("no call goes to a provider"); }, note: () => undefined });
  let live: GatewayPort = start();
  const gateway = new Proxy({} as GatewayPort, { get: (_, key) => { const v = Reflect.get(live, key, live) as unknown; return typeof v === "function" ? (v.bind(live) as unknown) : v; } });
  return {
    ledger_file, gateway, journal, notices, beforeAppend: (f) => { before = f; }, nextDay: () => { now += 86_400_000; },
    endRun: (runId) => { journal.endRun(runId); }, crash: () => { live = start(); }, otherProcess: start,
  };
}

describe("the contract of the gateway", () => {
  for (const c of gatewaySuite.cases) {
    it(`real gateway: ${c.name}`, async () => {
      const [result] = await runSuite({ port: gatewaySuite.port, cases: [c] }, subject);
      expect(result).toEqual({ name: c.name, passed: true });
    });
  }
});

describe("generated sequences", () => {
  const step = fc.record({
    type: fc.constantFrom("reserve", "reserve", "reserve", "used", "no-work", "unknown", "send", "reconcile", "crash", "day"),
    run: fc.constantFrom("a", "b"), tokens: fc.integer({ min: 1, max: 4000 }), part: fc.integer({ min: 0, max: 100 }),
  });
  const use = (tokens: number, part: number) => ({ fresh: 0, "cache-read": 0, "cache-write": Math.floor((tokens * part) / 100), output: Math.floor((tokens * part) / 100) });

  it("GW-3 GW-9 GW-10 the settled and open amounts stay in both limits, and the ledger agrees with the log", async () => {
    await fc.assert(fc.property(fc.array(step, { minLength: 10, maxLength: 40 }), async (steps) => {
      const s = subject();
      const RUN = 150_000n;
      const DAY = 200_000n;
      const open = () => Promise.all(["a", "b"].map((id) => s.gateway.openRun({ ...makeAccess(1, 1, id), run_limit: microUsd(RUN), daily_limit: microUsd(DAY) })));
      await open();
      let day = 0;
      /** The account of the test, from the answers only. */
      const all = new Map<string, { run: string; day: number; held: bigint; tokens: number; state: "open" | "sent" | "uncertain" | "ended" }>();
      const first = (...states: string[]) => [...all].find(([, r]) => states.includes(r.state));
      for (const [i, { type, run, tokens, part }] of steps.entries()) {
        if (type === "reserve") {
          const r = await s.gateway.reserve({ run_id: run, call_id: `c${i}`, model_alias: "default", max_input_tokens: tokens, max_output_tokens: tokens });
          if (r.ok) all.set(r.event.reservation_id, { run, day, held: BigInt(r.event.amount_microusd), tokens, state: "open" });
        } else if (type === "day") { s.nextDay(); day++; }
        else if (type === "crash") {
          s.crash();
          await open();
          for (const r of all.values()) {
            if (r.state === "open") Object.assign(r, { state: "ended", held: 0n });
            if (r.state === "sent") r.state = "uncertain";
          }
        } else if (type === "send") {
          const [id, r] = first("open") ?? [];
          if (id !== undefined && r !== undefined) { expect(await s.gateway.beginSend(id)).toBe(true); r.state = "sent"; }
        } else if (type === "reconcile") {
          const [id, r] = first("uncertain") ?? [];
          if (id === undefined || r === undefined) continue;
          const c = await s.gateway.reconcile(id, `e-${id}`, use(r.tokens, part));
          if (!c.ok) throw new Error(c.reason);
          Object.assign(r, { state: "ended", held: r.held + BigInt(c.event.difference_microusd) });
        } else {
          const [id, r] = first("open", "sent") ?? [];
          if (id === undefined || r === undefined) continue;
          const c = await s.gateway.close(id, type === "used" ? { type, use: use(r.tokens, part) } : { type });
          if (!c.ok) throw new Error(c.reason);
          Object.assign(r, { state: type === "unknown" ? "uncertain" : "ended", held: type === "no-work" ? 0n : BigInt(c.event.amount_microusd) });
        }
        const sum = (f: (r: { run: string; day: number }) => boolean) => [...all.values()].filter(f).reduce((n, r) => n + r.held, 0n);
        for (const id of ["a", "b"]) expect(sum((r) => r.run === id) <= RUN).toBe(true);
        for (let d = 0; d <= day; d++) expect(sum((r) => r.day === d) <= DAY).toBe(true);
      }
      for (const id of ["a", "b"]) {
        await s.gateway.closeRun(id);
        expect(disagreements(s.ledger_file, id, await s.journal.read(id))).toEqual([]);
      }
    }), { seed: 20261227, numRuns: 100 });
  });
});
