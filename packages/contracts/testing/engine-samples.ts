import type { CapabilityReport, EngineCapabilities, ProfileControls, TestedVersions } from "../src/index.ts";
import { hash } from "./samples.ts";

const hook = { availability: "enabled", mediation: "hook" } as const;

export const FULL_CAPABILITIES: EngineCapabilities = {
  candidate: true,
  operations: { file: hook, shell: hook, network: hook, mcp: hook, hostedTools: { availability: "unavailable", by: "engine-config" } },
  actionControl: true, controlFailure: "block", gateway: true, modelSnapshot: true, localSandbox: true, events: true, resume: true,
};

export const FULL_PROFILE: ProfileControls = {
  verification: "verified", prChecks: "verified", sandbox: "verified", gateway: "verified", eventLog: "verified",
};

/** A synthetic report with all capabilities verified. It does not describe a real engine. */
export function makeReport(stated: EngineCapabilities = FULL_CAPABILITIES): { report: CapabilityReport; versions: TestedVersions } {
  const versions = { adapterVersion: "1.0.0", engineVersion: "1.0.0", sandboxImageDigest: hash("image") };
  const v = "verified" as const;
  return {
    versions,
    report: {
      ...versions,
      stated,
      status: {
        operations: { file: v, shell: v, network: v, mcp: v, hostedTools: v },
        candidate: v, actionControl: v, controlFailure: v, gateway: v, modelSnapshot: v, localSandbox: v, events: v, resume: v,
      },
    },
  };
}
