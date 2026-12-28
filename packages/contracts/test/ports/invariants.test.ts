import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type StoragePort, actualCost, emptyRedactionHook, excessPermissions, maximumCost, microUsd, rebuildRun, zSandboxSpec,
} from "../../src/index.ts";
import {
  EventListStorage, FakeGateway, HISTORIES, IndexedStorage, RunLog, SAMPLE_GATEWAY, SAMPLE_PRICES, hash, makeSandboxSpec,
} from "../../testing/index.ts";
import { seeded } from "../seed.ts";

const price = SAMPLE_PRICES.models.default;

describe("GW-3 GW-9 budget invariants", () => {
  it("a reservation is never below the cost of a call with these limits", async () => {
    await fc.assert(
      fc.property(fc.nat(500_000), fc.nat(500_000), fc.nat(500_000), fc.nat(64_000), fc.nat(1000), (fresh, read, write, text, spare) => {
        const cost = actualCost(price, { input: { fresh, "cache-read": read, "cache-write": write }, output: { text } });
        expect(maximumCost(price, fresh + read + write + spare, text + spare) >= cost).toBe(true);
      }),
      seeded(2000),
    );
  });

  const step = fc.record({
    type: fc.constantFrom("reserve", "reserve", "reserve", "used", "no-work", "unknown", "reconcile", "crash"),
    run: fc.constantFrom("a", "b"),
    tokens: fc.integer({ min: 1, max: 4000 }),
    part: fc.integer({ min: 0, max: 100 }),
  });
  it("for each generated sequence, the spent and reserved amounts stay in both limits, and no money is lost", async () => {
    await fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), async (steps) => {
        const gateway = new FakeGateway(SAMPLE_GATEWAY);
        const RUN = 150_000n;
        const DAY = 200_000n;
        for (const run_id of ["a", "b"]) await gateway.openRun({ run_id, person_id: "me", run_limit: microUsd(RUN), daily_limit: microUsd(DAY) });
        // A separate account of the money, from the events only.
        const spent: Record<string, bigint> = { a: 0n, b: 0n };
        const open = new Map<string, { run: string; amount: bigint; tokens: number }>();
        const uncertain = new Map<string, { run: string; amount: bigint; tokens: number }>();
        const use = (tokens: number, part: number) => ({ input: { "cache-write": Math.floor((tokens * part) / 100) }, output: { text: Math.floor((tokens * part) / 100) } });
        for (const [i, s] of steps.entries()) {
          if (s.type === "reserve") {
            const r = await gateway.reserve({ run_id: s.run, call_id: `c${i}`, model_alias: "default", max_input_tokens: s.tokens, max_output_tokens: s.tokens, day: "d" });
            if (r.ok) open.set(r.event.reservation_id, { run: s.run, amount: BigInt(r.event.amount_microusd), tokens: s.tokens });
          } else if (s.type === "crash") gateway.crash();
          else if (s.type === "reconcile") {
            const [id, u] = [...uncertain][0] ?? [];
            if (id === undefined || u === undefined) continue;
            const r = await gateway.reconcile(id, "e", use(u.tokens, s.part));
            if (!r.ok) throw new Error(r.reason);
            spent[u.run] = (spent[u.run] ?? 0n) + BigInt(r.event.difference_microusd);
            uncertain.delete(id);
          } else {
            const [id, o] = [...open][0] ?? [];
            if (id === undefined || o === undefined) continue;
            const r = await gateway.close(id, s.type === "used" ? { type: "used", use: use(o.tokens, s.part) } : { type: s.type });
            if (!r.ok) throw new Error(r.reason);
            if ("released_microusd" in r.event) {
              expect(BigInt(r.event.amount_microusd) + BigInt(r.event.released_microusd)).toBe(o.amount);
              spent[o.run] = (spent[o.run] ?? 0n) + BigInt(r.event.amount_microusd);
              if (!r.event.certain) uncertain.set(id, o);
            } else expect(BigInt(r.event.amount_microusd)).toBe(o.amount);
            open.delete(id);
          }
          const held = (run: string) => (spent[run] ?? 0n) + [...open.values()].filter((o) => o.run === run).reduce((n, o) => n + o.amount, 0n);
          expect(held("a") >= 0n && held("b") >= 0n && held("a") <= RUN && held("b") <= RUN && held("a") + held("b") <= DAY).toBe(true);
          for (const run of ["a", "b"]) expect((await gateway.openReservations(run)).length).toBe([...open.values()].filter((o) => o.run === run).length);
        }
      }),
      seeded(300),
    );
  });
});

describe("EVT-1 EVT-8 storage invariants", () => {
  it("the two implementations give the same results for each generated sequence of appends", async () => {
    const history = HISTORIES.merged().log.finalize().events;
    await fc.assert(
      fc.property(fc.array(fc.tuple(fc.nat(history.length), fc.integer({ min: 1, max: 5 }), fc.constantFrom("my-co", "other-co")), { maxLength: 12 }), async (parts) => {
        const stores: StoragePort[] = [new EventListStorage(), new IndexedStorage()];
        for (const [from, count, org] of parts) {
          // Half of the appends continue at the end of the log, so the sequences become long.
          const next = (await stores[0]?.readRun(org, "0042"))?.length ?? 0;
          const begin = count % 2 === 0 ? from : next;
          const events = history.slice(begin, begin + count).map((e) => ({ ...e, envelope: { ...e.envelope, org_id: org } }) as typeof e);
          const [a, b] = await Promise.all(stores.map((s) => s.append(events)));
          expect(a).toEqual(b);
          const [x, y] = await Promise.all(stores.map((s) => s.readRun(org, "0042")));
          expect(x).toEqual(y);
          expect(x?.map((e) => (e as { envelope: { seq: number } }).envelope.seq)).toEqual(x?.map((_, i) => i + 1));
        }
      }),
      seeded(200),
    );
  });
  it("EVT-9 the state from the storage is the state of the history", async () => {
    for (const store of [new EventListStorage(), new IndexedStorage()]) {
      const log = HISTORIES.awaiting_decision().log;
      await store.append(log.events);
      expect(rebuildRun(await store.readRun("my-co", "0042"))).toEqual(rebuildRun(log.events));
    }
    expect(new RunLog().events).toEqual([]);
  });
});

describe("port data", () => {
  it("GW-7 the empty redaction hook changes nothing", async () => {
    const request = { model_alias: "default", max_output_tokens: 1, body: { text: "x" } };
    expect(await emptyRedactionHook(request)).toBe(request);
  });
  it("SBX-3 a specification must state its network, also if there is none", () => {
    const { network_allowlist, ...rest } = makeSandboxSpec();
    expect(network_allowlist).toEqual([]);
    expect(zSandboxSpec.safeParse(rest).success).toBe(false);
    for (const host of ["https://a.com", "*", "a.com/x", "A.com"]) expect(zSandboxSpec.safeParse(makeSandboxSpec({ network_allowlist: [host] })).success).toBe(false);
  });
  it("POL-5 the protected paths contain the policy, the checks, and the CI workflows", () => {
    expect(zSandboxSpec.safeParse(makeSandboxSpec({ read_only_paths: [] })).success).toBe(false);
    expect(zSandboxSpec.safeParse(makeSandboxSpec({ image_digest: hash("i") })).success).toBe(true);
  });
  it("ORG-3 ORG-4 names each permission that the person does not have", () => {
    const person = { kind: "person" as const, subject: "me", org_id: "o", team_ids: ["core"], roles: ["approver" as const], scope: ["runs"], expires_at: 10 };
    const request = { agent_id: "a", run_id: "1", team_ids: ["core", "web"], roles: ["approver" as const], scope: ["runs"], expires_at: 11 };
    expect(excessPermissions(person, request)).toEqual(["team:web", "role:approver", "expires_at"]);
  });
});
