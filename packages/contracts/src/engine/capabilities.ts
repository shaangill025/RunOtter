// @req ASR-5, ASR-8, ASR-9
/** Availability is one fact. Mediation is a different fact, and only an enabled operation has it. */
export type OperationControl =
  | { readonly availability: "enabled"; readonly mediation: "hook" | "none" }
  | { readonly availability: "unavailable"; readonly by: "engine-config" | "sandbox" | "not-present" };

export const OPERATION_KINDS = ["file", "shell", "network", "mcp", "hostedTools"] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

export interface EngineCapabilities {
  /** The harness can get the changes of the engine as a candidate commit. */
  readonly candidate: boolean;
  readonly operations: Readonly<Record<OperationKind, OperationControl>>;
  /** The engine calls the policy gate before a tool operates. */
  readonly actionHook: boolean;
  /** What the engine does with a tool call if its hook fails. `block` needs a test of each failure of HOOK_FAILURES. */
  readonly hookFailure: "block" | "allow" | "unknown";
  readonly gateway: boolean;
  readonly modelSnapshot: boolean;
  readonly localSandbox: boolean;
  readonly events: boolean;
  /** No effect on the assurance level. */
  readonly resume: boolean;
}

/** The failures that a contract test must cause before `hookFailure` can be `block` and verified. */
export const HOOK_FAILURES = ["crash", "timeout", "invalid-output", "gate-unreachable"] as const;

/** A status, not an assurance level. */
export type Verification = "verified" | "failed" | "unverified";
export type FlagCapability = Exclude<keyof EngineCapabilities, "operations">;

export interface CapabilityReport {
  readonly adapterVersion: string;
  readonly engineVersion: string;
  readonly sandboxImageDigest: string;
  readonly stated: EngineCapabilities;
  readonly status: { readonly operations: Readonly<Record<OperationKind, Verification>> } & Readonly<Record<FlagCapability, Verification>>;
}

/** The versions that a run uses. */
export type TestedVersions = Pick<CapabilityReport, "adapterVersion" | "engineVersion" | "sandboxImageDigest">;

export const UNKNOWN_OPERATION: OperationControl = { availability: "enabled", mediation: "none" };

/**
 * The capabilities that can contribute to a level. A capability that is not verified for exactly these versions
 * gets the value that gives no assurance. An operation gets the most dangerous condition: enabled and not mediated.
 */
export function effectiveCapabilities(report: CapabilityReport, used: TestedVersions): EngineCapabilities {
  const sameVersions =
    report.adapterVersion === used.adapterVersion &&
    report.engineVersion === used.engineVersion &&
    report.sandboxImageDigest === used.sandboxImageDigest;
  const { stated, status } = report;
  const verified = (s: Verification) => sameVersions && s === "verified";
  const flag = (key: Exclude<FlagCapability, "hookFailure">) => stated[key] && verified(status[key]);
  const operation = (kind: OperationKind) => (verified(status.operations[kind]) ? stated.operations[kind] : UNKNOWN_OPERATION);
  return {
    candidate: flag("candidate"),
    operations: {
      file: operation("file"),
      shell: operation("shell"),
      network: operation("network"),
      mcp: operation("mcp"),
      hostedTools: operation("hostedTools"),
    },
    actionHook: flag("actionHook"),
    hookFailure: verified(status.hookFailure) ? stated.hookFailure : "unknown",
    gateway: flag("gateway"),
    modelSnapshot: flag("modelSnapshot"),
    localSandbox: flag("localSandbox"),
    events: flag("events"),
    resume: flag("resume"),
  };
}
