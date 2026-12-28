import { describe, expect, it } from "vitest";
import { type Delivery, deliveryErrors, recoveryMethod } from "../../src/index.ts";
import { FULL_CAPABILITIES, MANIFEST, TASK, commit, hash, makePlan } from "../../testing/index.ts";

const delivery = (over: Partial<Delivery> = {}): Delivery => ({
  phase: "planning", reason: "start", task: TASK, feedback: [], manifest: MANIFEST,
  items: [{ content_hash: hash("agents"), text: "Rules" }], ...over,
});

describe("engine contracts (provisional)", () => {
  it("ENG-11 resumes only with a verified capability and existing session state", () => {
    expect(recoveryMethod(FULL_CAPABILITIES, true)).toBe("resume");
    expect(recoveryMethod(FULL_CAPABILITIES, false)).toBe("start");
    expect(recoveryMethod({ ...FULL_CAPABILITIES, resume: false }, true)).toBe("start");
  });
  it("ENG-10 a delivery agrees with its phase", () => {
    const repair = { ...MANIFEST, phase: "repairing" as const, candidate_sha: commit("c") };
    const feedback = [{ type: "failed-check", check_id: "types", candidate_sha: commit("c"), output: "error" }] as const;
    expect(deliveryErrors(delivery())).toEqual([]);
    expect(deliveryErrors(delivery({ phase: "running" }))).toHaveLength(2);
    expect(deliveryErrors(delivery({ reason: "revision" }))).toHaveLength(1);
    expect(deliveryErrors(delivery({ reason: "revision", plan: makePlan("1") }))).toEqual([]);
    expect(deliveryErrors(delivery({ phase: "repairing", reason: "repair", plan: makePlan("1"), manifest: repair }))).toHaveLength(1);
    expect(deliveryErrors(delivery({ phase: "repairing", reason: "repair", plan: makePlan("1"), manifest: repair, feedback }))).toEqual([]);
  });
  it("CTX-1 the text of a delivery is exactly the text that the manifest lists", () => {
    expect(deliveryErrors(delivery({ items: [] }))).toHaveLength(1);
    expect(deliveryErrors(delivery({ items: [{ content_hash: hash("other"), text: "x" }] }))).toHaveLength(1);
  });
});
