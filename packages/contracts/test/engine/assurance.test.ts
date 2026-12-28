import { describe, expect, it } from "vitest";
import {
  type CapabilityReport, type EngineCapabilities, CONTROL_FAILURES, OPERATION_KINDS, type OperationControl, PROFILE_CONTROLS,
  type ProfileControls, type Verification, assuranceLevel, effectiveCapabilities, levelOf, meetsMinimum,
} from "../../src/index.ts";
import { FULL_CAPABILITIES, FULL_PROFILE, makeReport } from "../../testing/index.ts";

const hooked: OperationControl = { availability: "enabled", mediation: "hook" };
const requested: OperationControl = { availability: "enabled", mediation: "request" };
const open: OperationControl = { availability: "enabled", mediation: "none" };
const off = (by: "engine-config" | "sandbox" | "not-present" = "engine-config"): OperationControl => ({ availability: "unavailable", by });
const CONTROLS = [hooked, requested, open, off("engine-config"), off("sandbox"), off("not-present")];
const BOOLS = [true, false];
const { versions } = makeReport();
const level = (c: Partial<EngineCapabilities>, p: Partial<ProfileControls> = {}) => {
  const r = levelOf({ ...FULL_CAPABILITIES, ...c }, { ...FULL_PROFILE, ...p });
  return r.status === "confirmed" ? r.level : "unconfirmed";
};
const operations = (over: Partial<EngineCapabilities["operations"]>) => ({ operations: { ...FULL_CAPABILITIES.operations, ...over } });

/** The rules of ASR-5 and ASR-10, written in a different form: one full condition for each level, from the top. */
function oracle(c: EngineCapabilities, p: Record<string, boolean>): string {
  const a0 = p.verification && p.prChecks && c.candidate;
  const a1 = a0 && p.sandbox && c.localSandbox;
  const noneOpen = !Object.values(c.operations).some((o) => o === open);
  const a2 = a1 && p.gateway && c.gateway && c.actionControl && c.controlFailure === "block" && noneOpen;
  if (a2 && p.eventLog && c.events && c.modelSnapshot) return "A3";
  return a2 ? "A2" : a1 ? "A1" : a0 ? "A0" : "unconfirmed";
}

describe("ASR-10 ENG-2 level for each combination of effective capabilities and profile controls", () => {
  // Test 1 examines all controls of the operations, and shows that only "enabled with no mediation" has an effect.
  // Test 2 is the full product of all other capabilities, all profile controls, and this condition for each operation.
  it("gives the expected level for each combination of the five operation controls and the hook", () => {
    let count = 0;
    for (const file of CONTROLS) for (const shell of CONTROLS) for (const network of CONTROLS) for (const mcp of CONTROLS) for (const hostedTools of CONTROLS)
      for (const actionControl of BOOLS)
        for (const controlFailure of ["block", "allow", "unknown"] as const) {
          const c = { ...FULL_CAPABILITIES, actionControl, controlFailure, operations: { file, shell, network, mcp, hostedTools } };
          const want = oracle(c, { verification: true, prChecks: true, sandbox: true, gateway: true, eventLog: true });
          const got = levelOf(c, FULL_PROFILE);
          if (got.status !== "confirmed" || got.level !== want) expect.fail(`${JSON.stringify(c)}: ${JSON.stringify(got)}, not ${want}`);
          count++;
        }
    expect(count).toBe(6 ** 5 * 6);
  });
  it("gives the expected level for the full product of all capabilities and profile controls", () => {
    let count = 0;
    for (let bits = 0; bits < 2 ** 17; bits++) {
      const b = (n: number) => (bits & (1 << n)) !== 0;
      const p = { verification: b(7), prChecks: b(8), sandbox: b(9), gateway: b(10), eventLog: b(11) };
      for (const controlFailure of ["block", "allow", "unknown"] as const) {
        const c: EngineCapabilities = {
          candidate: b(0), actionControl: b(1), gateway: b(2), modelSnapshot: b(3), localSandbox: b(4), events: b(5), resume: b(6),
          controlFailure,
          operations: {
            file: b(12) ? open : hooked, shell: b(13) ? open : off(), network: b(14) ? open : off("sandbox"),
            mcp: b(15) ? open : off("not-present"), hostedTools: b(16) ? open : requested,
          },
        };
        const status = (v: boolean) => (v ? "verified" : "failed") as Verification;
        const got = levelOf(c, {
          verification: status(p.verification), prChecks: status(p.prChecks), sandbox: status(p.sandbox),
          gateway: status(p.gateway), eventLog: status(p.eventLog),
        });
        const want = oracle(c, p);
        if ((got.status === "confirmed" ? got.level : got.status) !== want) expect.fail(`${JSON.stringify({ c, p })}: ${JSON.stringify(got)}, not ${want}`);
        count++;
      }
    }
    expect(count).toBe(2 ** 17 * 3);
  });
  it("names each condition that prevents the next level", () => {
    expect(levelOf(FULL_CAPABILITIES, FULL_PROFILE)).toEqual({ status: "confirmed", level: "A3", blockers: [] });
    expect(levelOf({ ...FULL_CAPABILITIES, gateway: false, ...operations({ mcp: open }) }, FULL_PROFILE)).toEqual({
      status: "confirmed", level: "A1", blockers: ["engine.gateway", "engine.operations.mcp"],
    });
    expect(levelOf({ ...FULL_CAPABILITIES, candidate: false }, FULL_PROFILE)).toEqual({ status: "unconfirmed", blockers: ["engine.candidate"] });
  });
  it.each(PROFILE_CONTROLS)("the profile control %s counts only if it is verified", (control) => {
    for (const s of ["failed", "unverified", "absent"] as const) expect(level({}, { [control]: s })).not.toBe("A3");
  });
});

describe("ASR-5 availability and mediation", () => {
  it("an operation that is unavailable does not decrease the level", () => {
    for (const by of ["engine-config", "sandbox", "not-present"] as const)
      for (const kind of OPERATION_KINDS) expect(level(operations({ [kind]: off(by) }))).toBe("A3");
    expect(level(operations({ shell: off() }))).toBe("A3");
  });
  it("an enabled operation without the hook gives A1 as the maximum, for each kind", () => {
    for (const kind of OPERATION_KINDS) expect(level(operations({ [kind]: open }))).toBe("A1");
  });
  it("A2 needs an action control that operates, also if all operations are unavailable", () => {
    const all = operations({ file: off(), shell: off(), network: off(), mcp: off(), hostedTools: off() });
    expect(level({ ...all, actionControl: false })).toBe("A1");
    expect(level(all)).toBe("A3");
  });
});

describe("ASR-8 a failed action control", () => {
  it("must block the call for A2 and A3", () => {
    expect(level({ controlFailure: "allow" })).toBe("A1");
    expect(level({ controlFailure: "unknown" })).toBe("A1");
    expect(CONTROL_FAILURES).toHaveLength(4);
  });
});

describe("ASR-9 verification status", () => {
  const rank = (r: ReturnType<typeof assuranceLevel>) => (r.status === "unconfirmed" ? -1 : ["A0", "A1", "A2", "A3"].indexOf(r.level));
  const setStatus = (r: CapabilityReport, key: string, s: Verification): CapabilityReport =>
    key.startsWith("operations.")
      ? { ...r, status: { ...r.status, operations: { ...r.status.operations, [key.slice(11)]: s } } }
      : { ...r, status: { ...r.status, [key]: s } };
  const keys = [
    "candidate", "actionControl", "controlFailure", "gateway", "modelSnapshot", "localSandbox", "events", "resume",
    ...OPERATION_KINDS.map((k) => `operations.${k}`),
  ];

  it("an engine with no test results has no confirmed level, and is rejected for each minimum", () => {
    const untested = keys.reduce((r, k) => setStatus(r, k, "unverified"), makeReport().report);
    const result = assuranceLevel(untested, versions, FULL_PROFILE);
    expect(result.status).toBe("unconfirmed");
    expect(meetsMinimum(result, "A0")).toBe(false);
  });
  it.each(keys)("%s: a status that is not verified never increases the level", (key) => {
    // Start from each stated value of this capability, also from the values that give no assurance.
    const base = makeReport().report;
    const stated: EngineCapabilities[] = [FULL_CAPABILITIES];
    if (key.startsWith("operations.")) for (const c of CONTROLS) stated.push({ ...FULL_CAPABILITIES, ...operations({ [key.slice(11)]: c }) });
    else if (key === "controlFailure") for (const h of ["allow", "unknown"] as const) stated.push({ ...FULL_CAPABILITIES, controlFailure: h });
    else stated.push({ ...FULL_CAPABILITIES, [key]: false });
    for (const s of stated) {
      const verified = rank(assuranceLevel({ ...base, stated: s }, versions, FULL_PROFILE));
      for (const status of ["failed", "unverified"] as const)
        expect(rank(assuranceLevel(setStatus({ ...base, stated: s }, key, status), versions, FULL_PROFILE))).toBeLessThanOrEqual(verified);
    }
  });
  it.each(keys.filter((k) => k !== "resume"))("%s: the level A3 is not possible without its verification", (key) => {
    const r = assuranceLevel(setStatus(makeReport().report, key, "unverified"), versions, FULL_PROFILE);
    expect(rank(r)).toBeLessThan(3);
  });
  it("a claim that a shell is off does not count until a test shows it", () => {
    const { report } = makeReport({ ...FULL_CAPABILITIES, ...operations({ shell: off() }) });
    expect(assuranceLevel(report, versions, FULL_PROFILE)).toMatchObject({ level: "A3" });
    expect(assuranceLevel(setStatus(report, "operations.shell", "unverified"), versions, FULL_PROFILE)).toMatchObject({
      level: "A1", blockers: ["engine.operations.shell"],
    });
  });
  it.each(["adapterVersion", "engineVersion", "sandboxImageDigest"] as const)("a result for a different %s does not count", (key) => {
    const { report } = makeReport();
    expect(assuranceLevel(report, { ...versions, [key]: "other" }, FULL_PROFILE).status).toBe("unconfirmed");
    expect(effectiveCapabilities(report, { ...versions, [key]: "other" }).gateway).toBe(false);
  });
});

describe("ASR-2 minimum level", () => {
  it("accepts a confirmed level at or above the minimum, and never decreases the minimum", () => {
    const a1 = levelOf({ ...FULL_CAPABILITIES, gateway: false }, FULL_PROFILE);
    expect((["A0", "A1", "A2", "A3"] as const).map((m) => meetsMinimum(a1, m))).toEqual([true, true, false, false]);
  });
});
