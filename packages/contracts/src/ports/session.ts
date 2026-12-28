// @req RUN-5, RUN-12, SBX-2, SBX-8, POL-17, POL-22
import type { PathResolution } from "../schemas/action.ts";
import type { Phase } from "../schemas/common.ts";
import type { PolicySnapshot, Revocation } from "../schemas/policy.ts";
import type { RunIdentity } from "../engine/adapter.ts";
import type { Archive, WorkspaceCopy } from "./archive.ts";
import type { ToolPort } from "./tools.ts";

export interface SessionInput {
  readonly run: RunIdentity;
  readonly phase: Phase;
  /** The files of the newest candidate commit, or of the start commit. Used only if the run has no volume. */
  readonly worktree: Archive;
  readonly policy: PolicySnapshot;
  /** A new container must not open a host that a revocation removed. */
  readonly revocations: readonly Revocation[];
  /** Paths with a finding that a person permitted. The agent sees an empty file (SEC-6). */
  readonly permitted_findings: readonly string[];
}

/** A question of `harness ask` in the container. The channel makes no decision and records nothing. */
export interface SessionQuestion {
  readonly text: string;
  readonly blocking: boolean;
  /** `undefined`: no person answered. Only the first call has an effect. */
  readonly answer: (text: string | undefined) => void;
}

export interface OpenSession {
  /** `new` in a recovery: the work after the last candidate commit is lost. The event records it as `remade`. */
  readonly volume: "new" | "existing";
  readonly workspace: string;
  readonly tools: ToolPort;
  /** The real path in the container, for the gate. An error gives `unresolved`, which gets the decision deny. */
  readonly resolve: (path: string) => Promise<PathResolution>;
  /** Ends when the session closes. */
  readonly questions: AsyncIterable<SessionQuestion>;
  /** Refuses a host that is not in the list of now, and then changes nothing. */
  readonly setNetwork: (hosts: readonly string[]) => Promise<{ ok: true } | { ok: false; reason: "larger-network" }>;
  /** Returns only after no process of the container can write. It can be repeated and gives the same lists. */
  readonly close: () => Promise<WorkspaceCopy>;
}

export type SessionRefusal = "run-has-container" | "link-in-path" | "aborted" | "unavailable";

export interface SessionEnvironment {
  /** After a refusal, no container of this call stays. */
  open(input: SessionInput, signal: AbortSignal): Promise<{ ok: true; session: OpenSession } | { ok: false; reason: SessionRefusal }>;
}
