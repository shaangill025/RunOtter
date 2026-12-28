// @req ASR-2, ASR-5, ASR-10, ENG-2
import { type AssuranceLevel, zAssuranceLevel } from "../schemas/common.ts";
import {
  type CapabilityReport, type EngineCapabilities, OPERATION_KINDS, type TestedVersions, type Verification,
  effectiveCapabilities,
} from "./capabilities.ts";

export const PROFILE_CONTROLS = ["verification", "prChecks", "sandbox", "gateway", "eventLog"] as const;
export type ProfileControl = (typeof PROFILE_CONTROLS)[number];
/** `verified`: the implementation is satisfactory in the contract suite of its port. */
export type ProfileControls = Readonly<Record<ProfileControl, Verification | "absent">>;

export type AssuranceResult =
  | { readonly status: "confirmed"; readonly level: AssuranceLevel; readonly blockers: readonly string[] }
  | { readonly status: "unconfirmed"; readonly blockers: readonly string[] };

const LEVELS = zAssuranceLevel.options;

/** The conditions of each level that are not satisfied. Each level also needs the conditions of the levels below it. */
function missing(c: EngineCapabilities, p: ProfileControls): Record<AssuranceLevel, string[]> {
  const profile = (name: ProfileControl) => (p[name] === "verified" ? [] : [`profile.${name}`]);
  const engine = (name: Exclude<keyof EngineCapabilities, "operations" | "controlFailure">) => (c[name] ? [] : [`engine.${name}`]);
  return {
    A0: [...profile("verification"), ...profile("prChecks"), ...engine("candidate")],
    A1: [...profile("sandbox"), ...engine("localSandbox")],
    A2: [
      ...profile("gateway"),
      ...engine("gateway"),
      ...engine("actionControl"),
      ...(c.controlFailure === "block" ? [] : ["engine.controlFailure"]),
      ...OPERATION_KINDS.filter((k) => {
        const o = c.operations[k];
        return o.availability === "enabled" && o.mediation === "none";
      }).map((k) => `engine.operations.${k}`),
    ],
    A3: [...profile("eventLog"), ...engine("events"), ...engine("modelSnapshot")],
  };
}

/** The level for capabilities that are already verified. Use `assuranceLevel` for a report of an adapter. */
export function levelOf(capabilities: EngineCapabilities, profile: ProfileControls): AssuranceResult {
  const gaps = missing(capabilities, profile);
  let level: AssuranceLevel | undefined;
  for (const next of LEVELS) {
    if (gaps[next].length > 0)
      return level === undefined ? { status: "unconfirmed", blockers: gaps[next] } : { status: "confirmed", level, blockers: gaps[next] };
    level = next;
  }
  return { status: "confirmed", level: "A3", blockers: [] };
}

export function assuranceLevel(report: CapabilityReport, used: TestedVersions, profile: ProfileControls): AssuranceResult {
  return levelOf(effectiveCapabilities(report, used), profile);
}

/** A run with no confirmed level, or with a level below the minimum, must be rejected. */
export function meetsMinimum(result: AssuranceResult, minimum: AssuranceLevel): boolean {
  return result.status === "confirmed" && LEVELS.indexOf(result.level) >= LEVELS.indexOf(minimum);
}
